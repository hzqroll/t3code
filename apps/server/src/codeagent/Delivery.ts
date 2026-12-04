import {
  CodeAgentCandidate,
  type CodeAgentDeliveryInput,
  CodeAgentDeliveryReport,
  type CodeAgentDeliveryRow,
  CodeAgentRequestError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { Database } from "./Database.ts";
import { blocked, DeliveryForge, type DeliveryIntent } from "./DeliveryForge.ts";
import { FinalAcceptance } from "./FinalAcceptance.ts";
import { Review } from "./Review.ts";

interface Approved {
  readonly requestId: string;
  readonly routeVersion: number;
  readonly decisionId: string;
  readonly reportHash: string;
  readonly receiptIds: ReadonlyArray<string>;
  readonly candidates: ReadonlyArray<{
    readonly candidate: CodeAgentCandidate;
    readonly repository: string | null;
  }>;
}
type Approval = (
  session: AuthenticatedSession,
  requestId: string,
) => Effect.Effect<Approved, CodeAgentRequestError>;
const encodeReport = Schema.encodeSync(Schema.fromJsonString(CodeAgentDeliveryReport));
const encodePlan = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      routeVersion: Schema.Int,
      reportHash: Schema.String,
      receipts: Schema.Array(Schema.String),
      targets: Schema.Array(
        Schema.Struct({ candidate: CodeAgentCandidate, repository: Schema.NullOr(Schema.String) }),
      ),
    }),
  ),
);
const decodeReport = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeAgentDeliveryReport));
const isRequestError = Schema.is(CodeAgentRequestError);
const protect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((error) =>
      isRequestError(error)
        ? error
        : new CodeAgentRequestError({
            reason: "storage-unavailable",
            message: "The delivery record is unavailable.",
          }),
    ),
  );

export const make = Effect.fn("Delivery.make")(function* (approved: Approval) {
  const db = yield* Database;
  const owner = yield* Review;
  const forge = yield* DeliveryForge;
  const lock = yield* Semaphore.make(1);
  yield* db`CREATE TABLE IF NOT EXISTS delivery_batch (
    request_id TEXT NOT NULL, decision_id TEXT NOT NULL, plan TEXT NOT NULL, report TEXT NOT NULL,
    PRIMARY KEY(request_id,decision_id))`;
  yield* db`CREATE TABLE IF NOT EXISTS delivery_receipt (
    request_id TEXT NOT NULL, decision_id TEXT NOT NULL, verified_at INTEGER NOT NULL, report TEXT NOT NULL,
    PRIMARY KEY(request_id,decision_id,verified_at))`;
  const saved = (input: CodeAgentDeliveryInput) => db<{
    plan: string;
    report: string;
  }>`SELECT plan,report
    FROM delivery_batch WHERE request_id=${input.requestId} AND decision_id=${input.decisionId}`;
  const read = Effect.fn("Delivery.read")(function* (
    s: AuthenticatedSession,
    input: CodeAgentDeliveryInput,
  ) {
    yield* owner.authorize(s);
    const [row] = yield* saved(input);
    return row ? yield* decodeReport(row.report) : null;
  }, protect);
  const reconcile = Effect.fn("Delivery.reconcile")(
    function* (s: AuthenticatedSession, input: CodeAgentDeliveryInput) {
      const check = Effect.fnUntraced(function* () {
        yield* owner.authorize(s);
        const a = yield* approved(s, input.requestId);
        if (a.decisionId !== input.decisionId || a.requestId !== input.requestId)
          return yield* blocked("The selected approval has been superseded.");
        if (
          a.candidates.length === 0 ||
          new Set(a.candidates.map((row) => row.candidate.repositoryId)).size !==
            a.candidates.length
        )
          return yield* blocked("The approval has an incomplete repository set.");
        return a;
      });
      const a = yield* check();
      const targets = [...a.candidates].sort((left, right) =>
        left.candidate.repositoryId.localeCompare(right.candidate.repositoryId),
      );
      const plan = encodePlan({
        routeVersion: a.routeVersion,
        reportHash: a.reportHash,
        receipts: a.receiptIds,
        targets,
      });
      const repositories: CodeAgentDeliveryRow[] = targets.map(({ candidate, repository }) => ({
        repositoryId: candidate.repositoryId,
        repository,
        sourceSha: candidate.sha,
        status: "pending",
        message: "",
        pull: null,
      }));
      const snapshot = (verifiedAt: number | null): CodeAgentDeliveryReport => ({
        ...input,
        verifiedAt,
        repositories: [...repositories],
        status:
          verifiedAt !== null
            ? "delivered"
            : repositories.some((row) => row.status === "verified")
              ? "partial"
              : repositories.some((row) => row.status === "blocked")
                ? "blocked"
                : "pending",
      });
      const store = (
        report: CodeAgentDeliveryReport,
      ) => db`UPDATE delivery_batch SET report=${encodeReport(report)}
      WHERE request_id=${input.requestId} AND decision_id=${input.decisionId} AND plan=${plan}`;
      yield* db.withTransaction(
        Effect.gen(function* () {
          const prior = (yield* saved(input))[0];
          if (!prior) {
            yield* db`INSERT INTO delivery_batch VALUES(${input.requestId},${input.decisionId},${plan},${encodeReport(snapshot(null))})`;
            return;
          }
          if (prior.plan !== plan)
            return yield* blocked("The repository plan differs from the approved delivery intent.");
          const previous = yield* decodeReport(prior.report);
          for (const [i, row] of previous.repositories.entries()) {
            repositories[i] = { ...row, status: "pending", message: "" };
          }
          yield* store(snapshot(null));
        }),
      );
      const recheck = Effect.fnUntraced(function* () {
        const current = yield* check();
        if (current.reportHash !== a.reportHash)
          return yield* blocked("The approval changed during delivery.");
      });
      const run = Effect.fnUntraced(function* (finalPass: boolean) {
        for (const [i, { candidate, repository }] of targets.entries()) {
          yield* recheck();
          const row = repositories[i]!;
          const result = yield* Effect.result(
            Effect.gen(function* () {
              if (!repository)
                return yield* blocked(
                  "The approval has no bound GitHub origin for this repository.",
                );
              const intent: DeliveryIntent = {
                candidate,
                repository,
                requestId: input.requestId,
                approval: a.decisionId,
                reportHash: a.reportHash,
                receiptIds: a.receiptIds,
              };
              const number = finalPass ? row.pull?.number : yield* forge.ensurePull(intent);
              if (!number) return yield* blocked("The repository has no verified PR number.");
              return yield* forge.observePull(intent, number);
            }),
          );
          repositories[i] =
            result._tag === "Success"
              ? { ...row, status: "verified", pull: result.success, message: "" }
              : { ...row, status: "blocked", message: result.failure.message };
          yield* store(snapshot(null));
        }
      });
      yield* run(false);
      if (repositories.every((row) => row.status === "verified")) yield* run(true);
      if (repositories.some((row) => row.status !== "verified")) return snapshot(null);
      yield* recheck();
      const now = yield* Clock.currentTimeMillis;
      const report = snapshot(now);
      yield* db.withTransaction(
        Effect.gen(function* () {
          yield* db`INSERT OR IGNORE INTO delivery_receipt VALUES(${input.requestId},${input.decisionId},${now},${encodeReport(report)})`;
          yield* store(report);
        }),
      );
      return report;
    },
    lock.withPermits(1),
    protect,
  );
  return { reconcile, read };
});

export class Delivery extends Context.Service<Delivery, Effect.Success<ReturnType<typeof make>>>()(
  "t3/codeagent/Delivery",
) {}
export const layer = Layer.effect(
  Delivery,
  Effect.flatMap(FinalAcceptance, (final) => make(final.approved)),
);
