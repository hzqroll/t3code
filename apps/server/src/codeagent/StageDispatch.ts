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
interface Attempt extends Assignment {
  readonly attemptId: string;
  readonly hostRunId: string | null;
  readonly threadId: string | null;
}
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
  const forRun = Effect.fn("StageDispatch.forRun")(function* (hostRunId: string) {
    const [attempt] = yield* sql<Attempt>`${columns} WHERE host_run_id=${hostRunId}`;
    if (!attempt)
      return yield* new StageError({ message: "The host run has no recorded stage assignment." });
    return attempt;
  });
  const get = Effect.fn("StageDispatch.get")(function* (attemptId: string) {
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
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* get(id);
        if (existing.hostRunId && existing.hostRunId !== runId)
          return yield* new StageError({
            message: "The execution host returned a conflicting run.",
          });
        yield* sql`UPDATE stage_attempt SET host_run_id=${runId} WHERE attempt_id=${id}`;
        yield* sql`DELETE FROM stage_outbox WHERE attempt_id=${id}`;
      }),
    );
    return runId;
  });
  const pending = sql<{
    attemptId: string;
  }>`SELECT attempt_id AS attemptId FROM stage_outbox ORDER BY created_at,attempt_id`;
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
    yield* sql`UPDATE stage_attempt SET host_run_id=${hostRunId} WHERE attempt_id=${attemptId}`;
    yield* sql`DELETE FROM stage_outbox WHERE attempt_id=${attemptId}`;
  }, sql.withTransaction);
  const list = sql<Attempt>`${columns} ORDER BY revision DESC, role, generation DESC LIMIT 100`;
  const byThread = Effect.fn("StageDispatch.byThread")(function* (threadId: string) {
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
    yield* sql`UPDATE stage_attempt SET host_run_id=${runId}, thread_id=${threadId} WHERE attempt_id=${id}`;
    yield* sql`DELETE FROM stage_outbox WHERE attempt_id=${id}`;
  }, sql.withTransaction);
  return { prepare, get, forRun, deliver, recover, bindThread, bindRun, list, byThread };
});

export class StageDispatch extends Context.Service<StageDispatch, Effect.Success<typeof make>>()(
  "t3/codeagent/StageDispatch",
) {}
export const layer = Layer.effect(StageDispatch, make);
