import { CodeAgentCandidate } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import { Database } from "./Database.ts";
import * as Workflows from "../workflows/Workflows.ts";

export const STAGE_WORKFLOW = "codeagent-stage";
export const STAGE_VERSION = 1;
export const Role = Schema.Literals(["author", "reviewer"]);
export type Role = typeof Role.Type;

export class StageError extends Schema.TaggedError<StageError>()("CodeAgentStageError", {
  message: Schema.String,
}) {}

export interface Assignment {
  readonly revision: number;
  readonly bodyHash: string;
  readonly role: Role;
  readonly generation: number;
  readonly project: string;
  readonly instanceId: string;
  readonly model: string;
  readonly policyId: string;
}
const decodeCandidate = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      candidate: CodeAgentCandidate,
    }),
  ),
);
interface RouteAssignment {
  readonly role: "reviewer";
  readonly requestId: string;
  readonly routeVersion: number;
  readonly candidateSha: string;
  readonly profileId: string;
  readonly project: string;
  readonly instanceId: string;
  readonly model: string;
  readonly policyId: string;
}
interface Receipt {
  readonly attemptId: string;
  readonly hostRunId: string | null;
  readonly threadId: string | null;
}
type RouteAttempt = RouteAssignment & Receipt;
type Attempt = Assignment & Receipt;
const make = Effect.gen(function* () {
  const sql = yield* Database;
  const random = yield* SecureRandom.SecureRandom;
  const columns = sql`SELECT attempt_id AS attemptId, revision, body_hash AS bodyHash, role, generation,
    project, instance_id AS instanceId, model, policy_id AS policyId, host_run_id AS hostRunId, thread_id AS threadId FROM stage_attempt`;
  const prepare = Effect.fn("StageDispatch.prepare")(function* (assignment: Assignment) {
    const { revision, bodyHash, role, generation, project, instanceId, model, policyId } =
      assignment;
    const current =
      yield* sql`SELECT 1 FROM artifact_revision r JOIN approval_decision d USING(revision)
      WHERE r.revision=${revision} AND r.body_hash=${bodyHash} AND d.decision='approve'
      AND r.revision=(SELECT MAX(revision) FROM artifact_revision)`;
    if (!current.length)
      return yield* new StageError({
        message: "An approval for the current revision is required.",
      });
    const prior =
      yield* sql<Attempt>`${columns} WHERE revision=${revision} AND role=${role} AND generation=${generation}`;
    if (prior[0]) {
      const row = prior[0];
      if (
        row.project !== project ||
        row.instanceId !== instanceId ||
        row.model !== model ||
        row.policyId !== policyId
      )
        return yield* new StageError({
          message: "This stage was assigned to a different execution profile.",
        });
      return row.attemptId;
    }
    const attemptId = yield* random.randomBytes(16).pipe(Effect.map(Hex.encode));
    yield* sql`INSERT INTO stage_attempt(attempt_id,revision,body_hash,role,generation,project,instance_id,model,policy_id)
      VALUES(${attemptId},${revision},${bodyHash},${role},${generation},${project},${instanceId},${model},${policyId})`;
    yield* sql`INSERT INTO stage_outbox(attempt_id,created_at) VALUES(${attemptId},${yield* Clock.currentTimeMillis})`;
    return attemptId;
  }, sql.withTransaction);
  const routeColumns = sql`SELECT attempt_id AS attemptId, request_id AS requestId,
    route_version AS routeVersion, candidate_sha AS candidateSha, profile_id AS profileId,
    'reviewer' AS role, project, instance_id AS instanceId, model, policy_id AS policyId,
    host_run_id AS hostRunId, thread_id AS threadId FROM route_review_attempt`;
  const routeCandidate = Effect.fn("StageDispatch.routeCandidate")(function* (
    requestId: string,
    routeVersion: number,
  ) {
    const [row] = yield* sql<{
      id: string;
      projectId: string;
      requirement: string;
      note: string;
      route: "simple" | "full";
      result: string;
    }>`SELECT a.id, p.project_id AS projectId,p.requirement,r.note,r.route,a.result
      FROM development_attempt a JOIN development_request p ON p.id=a.request_id
      JOIN development_route r ON r.request_id=a.request_id AND r.version=a.route_version
      WHERE a.request_id=${requestId} AND a.route_version=${routeVersion} AND a.kind='author'
      AND json_extract(a.result,'$.outcome')='candidate'`;
    if (!row)
      return yield* new StageError({ message: "A candidate on the current route is required." });
    return { ...row, ...(yield* decodeCandidate(row.result)) };
  });
  const prepareRouteReview = Effect.fn("StageDispatch.prepareRouteReview")(function* (
    assignment: Omit<RouteAssignment, "role" | "candidateSha">,
    replacing: string | undefined,
  ) {
    const { requestId, routeVersion, profileId, project, instanceId, model, policyId } = assignment;
    const [current] = yield* sql<{
      version: number;
    }>`SELECT version FROM development_route WHERE request_id=${requestId} ORDER BY version DESC LIMIT 1`;
    if (current?.version !== routeVersion)
      return yield* new StageError({ message: "A candidate on the current route is required." });
    const { candidate } = yield* routeCandidate(requestId, routeVersion);
    const [prior] =
      yield* sql<RouteAttempt>`${routeColumns} WHERE request_id=${requestId} AND route_version=${routeVersion} ORDER BY rowid DESC LIMIT 1`;
    if (replacing !== undefined && prior?.attemptId !== replacing)
      return yield* new StageError({
        message: "The current review attempt has changed. Refresh and try again.",
      });
    if (prior && replacing === undefined) {
      if (
        prior.profileId !== profileId ||
        prior.policyId !== policyId ||
        prior.candidateSha !== candidate.sha
      )
        return yield* new StageError({
          message: "This route review already has a pinned profile and candidate.",
        });
      return prior.attemptId;
    }
    const attemptId = yield* random.randomBytes(16).pipe(Effect.map(Hex.encode));
    yield* sql`INSERT INTO route_review_attempt(attempt_id,request_id,route_version,candidate_sha,profile_id,project,instance_id,model,policy_id)
      VALUES(${attemptId},${requestId},${routeVersion},${candidate.sha},${profileId},${project},${instanceId},${model},${policyId})`;
    return attemptId;
  }, sql.withTransaction);
  const forRun = Effect.fn("StageDispatch.forRun")(function* (hostRunId: string) {
    const [route] = yield* sql<RouteAttempt>`${routeColumns} WHERE host_run_id=${hostRunId}`;
    if (route) return route;
    const [attempt] = yield* sql<Attempt>`${columns} WHERE host_run_id=${hostRunId}`;
    if (!attempt)
      return yield* new StageError({ message: "The host run has no recorded stage assignment." });
    return attempt;
  });
  const get = Effect.fn("StageDispatch.get")(function* (attemptId: string) {
    const [route] = yield* sql<RouteAttempt>`${routeColumns} WHERE attempt_id=${attemptId}`;
    if (route) return route;
    const [attempt] = yield* sql<Attempt>`${columns} WHERE attempt_id=${attemptId}`;
    if (!attempt) return yield* new StageError({ message: "The stage attempt does not exist." });
    return attempt;
  });
  const deliver = Effect.fn("StageDispatch.deliver")(function* (id: string) {
    const attempt = yield* get(id);
    if (attempt.hostRunId) return attempt.hostRunId;
    const host = yield* Workflows.Workflows;
    const { runId } = yield* host.start(
      STAGE_WORKFLOW,
      { attemptId: id },
      { version: STAGE_VERSION, idempotencyKey: id },
    );
    yield* bindRun(id, runId);
    return runId;
  });
  const pending = sql<{
    attemptId: string;
  }>`SELECT attemptId FROM (
    SELECT attempt_id AS attemptId,created_at FROM stage_outbox UNION ALL
    SELECT attempt_id AS attemptId,0 AS created_at FROM route_review_attempt WHERE host_run_id IS NULL
    ) ORDER BY created_at,attemptId`;
  const recover = Effect.fn("StageDispatch.recover")(function* () {
    // One blocked assignment must not prevent other pending attempts from reconciling.
    const rows = yield* pending;
    return yield* Effect.forEach(rows, (row) => deliver(row.attemptId).pipe(Effect.result));
  });
  const bindRun = Effect.fn("StageDispatch.bindRun")(function* (
    attemptId: string,
    hostRunId: string,
  ) {
    const row = yield* get(attemptId);
    if (row.hostRunId && row.hostRunId !== hostRunId)
      return yield* new StageError({ message: "The attempt is assigned to another host run." });
    if ("requestId" in row) {
      yield* sql`UPDATE route_review_attempt SET host_run_id=${hostRunId} WHERE attempt_id=${attemptId}`;
      return;
    }
    yield* sql`UPDATE stage_attempt SET host_run_id=${hostRunId} WHERE attempt_id=${attemptId}`;
    yield* sql`DELETE FROM stage_outbox WHERE attempt_id=${attemptId}`;
  }, sql.withTransaction);
  const list = sql<Attempt>`${columns} ORDER BY revision DESC, role, generation DESC LIMIT 100`;
  const byThread = Effect.fn("StageDispatch.byThread")(function* (threadId: string) {
    const [route] = yield* sql<RouteAttempt>`${routeColumns} WHERE thread_id=${threadId}`;
    if (route) return route;
    const [row] = yield* sql<Attempt>`${columns} WHERE thread_id=${threadId}`;
    if (!row)
      return yield* new StageError({ message: "The role thread has no active assignment." });
    return row;
  });
  const bindThread = Effect.fn("StageDispatch.bindThread")(function* (
    id: string,
    runId: string,
    threadId: string,
  ) {
    const attempt = yield* get(id);
    if (
      (attempt.hostRunId && attempt.hostRunId !== runId) ||
      (attempt.threadId && attempt.threadId !== threadId)
    )
      return yield* new StageError({
        message: "The thread or host run belongs to a different execution.",
      });
    if ("requestId" in attempt) {
      yield* sql`UPDATE route_review_attempt SET host_run_id=${runId}, thread_id=${threadId} WHERE attempt_id=${id}`;
      return;
    }
    yield* sql`UPDATE stage_attempt SET host_run_id=${runId}, thread_id=${threadId} WHERE attempt_id=${id}`;
    yield* sql`DELETE FROM stage_outbox WHERE attempt_id=${id}`;
  }, sql.withTransaction);
  return {
    prepare,
    prepareRouteReview,
    routeCandidate,
    get,
    forRun,
    deliver,
    recover,
    bindThread,
    bindRun,
    list,
    byThread,
  };
});

export class StageDispatch extends Context.Service<StageDispatch, Effect.Success<typeof make>>()(
  "t3/codeagent/StageDispatch",
) {}
export const layer = Layer.effect(StageDispatch, make);
