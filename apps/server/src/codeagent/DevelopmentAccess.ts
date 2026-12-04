import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { Database } from "./Database.ts";
import { DevelopmentGit } from "./DevelopmentGit.ts";
import { StageError } from "./StageDispatch.ts";
import { DEVELOPMENT_AUTHOR_PREFIX, DEVELOPMENT_THREAD_PREFIX } from "./roleIsolation.ts";

const make = Effect.gen(function* () {
  const db = yield* Database;
  const host = yield* SqlClient.SqlClient;
  const git = yield* DevelopmentGit;
  const active = Effect.fn("CodeAgentDevelopment.activeThread")(function* (threadId: string) {
    if (!threadId.startsWith(DEVELOPMENT_THREAD_PREFIX)) return null;
    const [attempt] = yield* db<{
      id: string;
      kind: "author" | "plan";
      instanceId: string;
      hostRunId: string;
    }>`
      SELECT a.id, a.kind, a.instance_id AS instanceId, a.host_run_id AS hostRunId
      FROM development_attempt a
      WHERE a.thread_id=${threadId} AND a.result IS NULL AND a.host_run_id IS NOT NULL
        AND (a.kind='plan' OR a.route_version=(SELECT MAX(version) FROM development_route WHERE request_id=a.request_id))`;
    if (!attempt) return null;
    const runs = yield* host`SELECT 1 FROM workflow_runs WHERE run_id=${attempt.hostRunId}
      AND workflow='codeagent-development' AND version=1 AND idempotency_key=${attempt.id}
      AND status IN ('running','waiting')`;
    return runs.length === 1 ? attempt : null;
  });
  const authorWorkspace = Effect.fn("CodeAgentDevelopment.authorWorkspace")(function* (
    threadId: string,
    instanceId: string,
    cwd?: string | null,
  ) {
    const attempt = yield* active(threadId);
    if (
      attempt?.kind !== "author" ||
      attempt.instanceId !== instanceId ||
      threadId !== DEVELOPMENT_AUTHOR_PREFIX + attempt.id
    )
      return yield* new StageError({
        message: "This author thread has no active workspace assignment.",
      });
    const work = yield* git.verify(attempt.id);
    if (cwd != null && cwd !== work.workspace)
      return yield* new StageError({ message: "The author must run in its assigned worktree." });
    return { workspace: work.workspace, repository: work.repository };
  });
  return { active, authorWorkspace };
});
export class DevelopmentAccess extends Context.Service<
  DevelopmentAccess,
  Effect.Success<typeof make>
>()("t3/codeagent/DevelopmentAccess") {}
export const layer = Layer.effect(DevelopmentAccess, make);
