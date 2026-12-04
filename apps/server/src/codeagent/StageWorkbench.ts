import { Evidence } from "./Evidence.ts";
import * as Schema from "effect/Schema";
import { CodeAgentRequestError, type CodeAgentStartStage } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { Database } from "./Database.ts";
import { Review } from "./Review.ts";
import { RoleProfiles } from "./RoleProfiles.ts";
import { StageDispatch, StageError } from "./StageDispatch.ts";

const fail = (message: string) => new StageError({ message });
const isRequestError = Schema.is(CodeAgentRequestError);
const isStageError = Schema.is(StageError);
const isWorkflowInputError = Schema.is(Workflows.WorkflowInputError);
const guard = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((error) => {
      if (isRequestError(error)) return error;
      return new CodeAgentRequestError({
        reason: "stage-unavailable",
        message: isStageError(error)
          ? error.message
          : isWorkflowInputError(error)
            ? error.problem
            : "Could not reconcile the stage with its execution host.",
      });
    }),
  );
const make = Effect.gen(function* () {
  const stages = yield* StageDispatch;
  const evidence = yield* Evidence;
  const profiles = yield* RoleProfiles;
  const review = yield* Review;
  const db = yield* Database;
  const list = Effect.fn("CodeAgentStage.list")(function* (
    session: AuthenticatedSession,
    host: Workflows.Workflows["Service"],
  ) {
    yield* review.authorize(session);
    const catalog = (yield* profiles.list()).map(({ id, role, model }) => ({ id, role, model }));
    const attempts = yield* Effect.forEach(yield* stages.list, (r) =>
      Effect.gen(function* () {
        const state = r.hostRunId
          ? yield* host.get(r.hostRunId).pipe(
              Effect.map((v) => ({ status: v.run.status, detail: v.run.detail })),
              Effect.orElseSucceed(() => ({ status: "unavailable", detail: null })),
            )
          : { status: "queued", detail: null };
        return {
          attemptId: r.attemptId,
          revision: r.revision,
          role: r.role,
          generation: r.generation,
          model: r.model,
          hostRunId: r.hostRunId,
          threadId: r.threadId,
          ...state,
        };
      }),
    );
    return { profiles: catalog, attempts, evidence: yield* evidence.list };
  }, guard);
  const start = Effect.fn("CodeAgentStage.start")(function* (
    session: AuthenticatedSession,
    input: CodeAgentStartStage,
    host: Workflows.Workflows["Service"],
  ) {
    yield* review.authorize(session);
    const selected = yield* profiles.resolve(input.profileId, input.role);
    const last = yield* db<{
      generation: number;
      hostRunId: string | null;
    }>`SELECT generation,host_run_id AS hostRunId FROM stage_attempt WHERE revision=${input.revision} AND role=${input.role} ORDER BY generation DESC LIMIT 1`;
    const previous = last[0];
    if (previous && input.generation === previous.generation + 1) {
      if (!previous.hostRunId)
        return yield* fail("The previous attempt still awaits its host receipt.");
      const { run } = yield* host.get(previous.hostRunId);
      // Paused T3 runs can resume. Cancel the active attempt before selecting its replacement.
      if (run.status !== "cancelled" && run.status !== "stopped" && run.status !== "skipped")
        return yield* fail("Cancel the previous role task before switching its execution profile.");
    } else if (input.generation !== (previous?.generation ?? 1))
      return yield* fail("The role generation changed. Reload its assignments.");
    const id = yield* db.withTransaction(
      Effect.gen(function* () {
        yield* review.authorize(session);
        return yield* stages.prepare({
          ...selected,
          revision: input.revision,
          bodyHash: input.bodyHash,
          generation: input.generation,
        });
      }),
    );
    return yield* stages.deliver(id).pipe(Effect.provideService(Workflows.Workflows, host));
  }, guard);
  const readEvidence = Effect.fn("CodeAgentStage.readEvidence")(function* (
    session: AuthenticatedSession,
    attemptId: string,
    receipt: string,
  ) {
    return yield* evidence.read(session, attemptId, receipt);
  }, guard);
  return { list, start, readEvidence };
});
export class StageWorkbench extends Context.Service<StageWorkbench, Effect.Success<typeof make>>()(
  "t3/codeagent/StageWorkbench",
) {}
export const layer = Layer.effect(StageWorkbench, make);
