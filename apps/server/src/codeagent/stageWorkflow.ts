import { CodeAgentRouteReviewResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { agent } from "../workflows/workflowAgent.ts";
import { workflow, step } from "../workflows/workflow.ts";
import { Role, STAGE_VERSION, STAGE_WORKFLOW } from "./StageDispatch.ts";

export const StageLaunch = Schema.Struct({
  project: Schema.String,
  instanceId: Schema.String,
  model: Schema.String,
  role: Role,
  brief: Schema.String,
  routeReview: Schema.optionalKey(Schema.Boolean),
});
export type StageLaunch = typeof StageLaunch.Type;

export const stageWorkflow = <E, E2>(
  resolve: (attemptId: string, runId: string) => Effect.Effect<StageLaunch, E>,
  finish: (
    attemptId: string,
    runId: string,
    threadId: string,
    result?: typeof CodeAgentRouteReviewResult.Type,
  ) => Effect.Effect<void, E2>,
) =>
  workflow(
    STAGE_WORKFLOW,
    {
      version: STAGE_VERSION,
      payload: Schema.Struct({ attemptId: Schema.String }),
    },
    Effect.fn(function* ({ attemptId }, run) {
      const assignment = yield* step(
        "assignment",
        { returns: StageLaunch },
        resolve(attemptId, run.id),
      );
      const options = {
        project: assignment.project,
        model: { instanceId: assignment.instanceId, model: assignment.model },
        title: "codeAgent · " + assignment.role,
        brief: assignment.brief,
      };
      if (assignment.routeReview) {
        const task = yield* agent("role", {
          ...options,
          returns: CodeAgentRouteReviewResult,
          timeout: "15 minutes",
        });
        return yield* step(
          "receipt",
          { returns: Schema.Void },
          finish(attemptId, run.id, task.thread.threadId, task.value),
        );
      }
      const task = yield* agent("role", options);
      yield* step(
        "receipt",
        { returns: Schema.Void },
        finish(attemptId, run.id, task.thread.threadId),
      );
    }),
  );
