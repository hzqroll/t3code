import { CodeAgentAuthorResult, CodeAgentRecommendation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { agent } from "../workflows/workflowAgent.ts";
import { step, workflow } from "../workflows/workflow.ts";
import {
  DEVELOPMENT_VERSION,
  DEVELOPMENT_WORKFLOW,
  DevelopmentKind,
  type Development,
} from "./Development.ts";

const Launch = Schema.Struct({
  kind: DevelopmentKind,
  project: Schema.String,
  brief: Schema.String,
  instanceId: Schema.String,
  model: Schema.String,
});

export const developmentWorkflow = (development: Development["Service"]) =>
  workflow(
    DEVELOPMENT_WORKFLOW,
    {
      version: DEVELOPMENT_VERSION,
      payload: Schema.Struct({ attemptId: Schema.String }),
    },
    Effect.fn(function* ({ attemptId }, run) {
      const assignment = yield* step(
        "assignment",
        { returns: Launch },
        development.resolve(attemptId, run.id),
      );
      const options = {
        project: assignment.project,
        model: { instanceId: assignment.instanceId, model: assignment.model },
        brief: assignment.brief,
      };
      const task =
        assignment.kind === "plan"
          ? yield* agent("recommendation", {
              ...options,
              title: "codeAgent · route recommendation",
              returns: CodeAgentRecommendation,
              timeout: "10 minutes",
            })
          : yield* agent("author", {
              ...options,
              title: "codeAgent · candidate author",
              returns: CodeAgentAuthorResult,
              timeout: "30 minutes",
            });
      yield* step(
        "receipt",
        { returns: Schema.Void },
        development.finish(attemptId, run.id, task.thread.threadId, task.value),
      );
    }),
  );
