import {
  type CodeAgentCandidate,
  CodeAgentRequestError,
  CodeAgentDependencyPreview,
  CodeAgentDependencyBinding,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { VcsProcess } from "../vcs/VcsProcess.ts";

const decodePreview = Schema.decodeEffect(Schema.fromJsonString(CodeAgentDependencyPreview));
const sameDependency = Schema.toEquivalence(CodeAgentDependencyBinding);

export const githubRepository = (remote: string): string | null => {
  const match =
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      remote,
    );
  if (!match || [match[1], match[2]].some((part) => part === "." || part === "..")) return null;
  return `github.com/${match[1]}/${match[2]}`.toLowerCase();
};

export const capture = Effect.fn("DeliveryTarget.capture")(function* (
  db: SqlClient.SqlClient,
  vcs: VcsProcess["Service"],
  requestId: string,
  routeVersion: number,
  candidate: CodeAgentCandidate,
) {
  const [repo] = yield* db<{
    folder: string;
    base: string;
    scope: string | null;
  }>`SELECT repo.folder,repo.base_branch AS base,dep.preview AS scope FROM development_repository repo
    JOIN development_request req ON req.project_id=repo.project_id
    JOIN development_route route ON route.request_id=req.id
    LEFT JOIN development_dependency dep ON dep.request_id=req.id AND dep.route_version=route.version
    WHERE req.id=${requestId} AND route.version=${routeVersion} AND repo.id=${candidate.repositoryId}
      AND repo.version=${candidate.repositoryVersion}`;
  if (!repo) return null;
  if (candidate.dependency || repo.scope) {
    if (!candidate.dependency || !repo.scope) return null;
    const preview = yield* decodePreview(repo.scope);
    if (
      !sameDependency(candidate.dependency, preview) ||
      candidate.baseBranch !== preview.startBranch ||
      candidate.baseSha !== preview.startSha
    )
      return null;
  } else if (repo.base !== candidate.baseBranch) return null;
  const remote = yield* vcs
    .run({
      operation: "codeAgent.delivery.capture",
      command: "git",
      cwd: repo.folder,
      args: ["config", "--local", "--get-all", "remote.origin.url"],
      allowNonZeroExit: true,
      env: { GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_CONFIG: undefined },
    })
    .pipe(
      Effect.mapError(
        () =>
          new CodeAgentRequestError({
            reason: "stage-unavailable",
            message: "The registered delivery checkout is unavailable.",
          }),
      ),
    );
  if (remote.exitCode !== 0 || remote.stdoutTruncated) return null;
  const repository = githubRepository(remote.stdout.trim());
  return candidate.dependency && repository !== candidate.dependency.repository ? null : repository;
});
