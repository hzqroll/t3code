import {
  CodeAgentCandidate,
  CodeAgentDependencyBinding,
  CodeAgentDependencyPreview,
  type CodeAgentDependencyPreviewInput,
  CodeAgentRequestError,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { VcsProcess } from "../vcs/VcsProcess.ts";
import type { DevelopmentGit } from "./DevelopmentGit.ts";
import { githubRepository } from "./DeliveryTarget.ts";

type Vcs = VcsProcess["Service"];
const conflict = (message: string) =>
  new CodeAgentRequestError({ reason: "stale-revision", message });
export const encodePreview = Schema.encodeSync(Schema.fromJsonString(CodeAgentDependencyPreview));
export const decodePreview = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeAgentDependencyPreview),
);
const decodeCandidate = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ outcome: Schema.Literal("candidate"), candidate: CodeAgentCandidate }),
  ),
);
const encodeIdentity = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Int]))),
);
const digest = (provider: Digest.Digest["Service"], text: string) =>
  provider.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
function git(
  vcs: Vcs,
  cwd: string,
  args: readonly string[],
  allowNonZeroExit = false,
  alternates?: string,
) {
  return vcs
    .run({
      operation: "codeAgent.dependency.git",
      command: "git",
      cwd,
      args: [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotePath=true",
        ...args,
      ],
      allowNonZeroExit,
      timeoutMs: 45_000,
      maxOutputBytes: 256 * 1024,
      env: {
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_PARAMETERS: undefined,
        GIT_CONFIG_COUNT: "0",
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
        GIT_COMMON_DIR: undefined,
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "ssh",
      },
    })
    .pipe(
      Effect.mapError(() =>
        conflict(
          "Git " + args[0] + " could not read the repository or compare the pinned branches.",
        ),
      ),
    );
}

const compare = Effect.fn("DependencyScope.compare")(function* (
  vcs: Vcs,
  fs: FileSystem.FileSystem,
  path: Path.Path,
  provider: Digest.Digest["Service"],
  repository: string,
  sourceDir: string,
  registryDir: string,
  startSha: string,
  targetBranch: string,
  candidateSha?: string,
) {
  const tmp = yield* fs.makeTempDirectoryScoped();
  if (
    targetBranch.startsWith("-") ||
    !targetBranch.length ||
    (yield* git(vcs, tmp, ["check-ref-format", "refs/heads/" + targetBranch], true)).exitCode !== 0
  )
    return yield* conflict("Choose a valid delivery target branch.");
  const url = "git@github.com:" + repository.slice("github.com/".length) + ".git",
    ref = "refs/heads/" + targetBranch;
  const heads = yield* git(vcs, tmp, ["ls-remote", "--refs", "--heads", "--", url, ref]);
  const [targetSha, observedRef] = heads.stdout.trim().split("\t");
  if (heads.stdoutTruncated || !targetSha || !objectId.test(targetSha) || ref !== observedRef)
    return yield* conflict("The delivery target branch does not exist at the registered origin.");
  const objects = yield* Effect.forEach([...new Set([sourceDir, registryDir])], (dir) =>
    git(vcs, dir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).pipe(
      Effect.map((result) => result.stdout.trim()),
    ),
  );
  const delimiter = path.sep === "\\" ? ";" : ":";
  if (objects.some((dir) => !path.isAbsolute(dir) || dir.includes(delimiter) || /[\r\n]/.test(dir)))
    return yield* conflict("Cannot safely address these Git object directories.");
  const alternates = objects.join(delimiter);
  yield* git(vcs, tmp, [
    "init",
    "--bare",
    "--template=",
    "--object-format=" + (startSha.length === 40 ? "sha1" : "sha256"),
    ".",
  ]);
  const local = (args: readonly string[], allow = false) =>
    git(vcs, tmp, ["--git-dir", tmp, ...args], allow, alternates);
  if ((yield* local(["cat-file", "-e", targetSha + "^{commit}"], true)).exitCode !== 0) {
    yield* local(["fetch", "--no-tags", "--no-recurse-submodules", "--", url, ref]);
    if ((yield* local(["rev-parse", "FETCH_HEAD"])).stdout.trim() !== targetSha)
      return yield* conflict("The delivery target changed during comparison.");
  }
  const merge = (yield* local(["merge-base", "--all", startSha, targetSha], true)).stdout.trim();
  if (!objectId.test(merge))
    return yield* conflict("The selected commits have no single merge base.");
  if (candidateSha) {
    const parent = (yield* local(["rev-list", "--parents", "-n", "1", candidateSha])).stdout.trim();
    const candidateMerge = (yield* local(
      ["merge-base", "--all", candidateSha, targetSha],
      true,
    )).stdout.trim();
    if (parent !== candidateSha + " " + startSha || candidateMerge !== merge)
      return yield* conflict("The candidate is outside the confirmed dependency range.");
  }
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
  const [names, changes] = yield* Effect.all(
    [
      local([...diff, "--name-status", "-z", merge, startSha, "--"]),
      local([...diff, "--binary", "--full-index", merge, startSha, "--"]),
    ],
    { concurrency: 2 },
  );
  if (changes.stdout.includes("\uFFFD"))
    return yield* conflict("The dependency patch could not be displayed without replacing bytes.");
  if (names.stdoutTruncated || changes.stdoutTruncated)
    return yield* conflict(
      "This dependency diff exceeds the preview limit. Narrow the starting branch before approving.",
    );
  const tokens = names.stdout.split("\0");
  tokens.pop();
  const files: { status: string; path: string }[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const status = tokens[i],
      file = tokens[i + 1];
    if (!status || !file || file.includes("\uFFFD"))
      return yield* conflict("A dependency filename could not be displayed unambiguously.");
    files.push({ status, path: file });
  }
  const diffHash = yield* digest(provider, changes.stdout);
  return { targetSha, mergeBase: merge, files, patch: changes.stdout, diffHash };
}, Effect.scoped);

export const binding = (p: CodeAgentDependencyPreview): CodeAgentDependencyBinding => ({
  repository: p.repository,
  startBranch: p.startBranch,
  startSha: p.startSha,
  targetBranch: p.targetBranch,
  targetSha: p.targetSha,
  mergeBase: p.mergeBase,
  diffHash: p.diffHash,
  fingerprint: p.fingerprint,
});
export const make = Effect.fn("DependencyScope.make")(function* (
  db: SqlClient.SqlClient,
  vcs: Vcs,
  development: DevelopmentGit["Service"],
) {
  const fs = yield* FileSystem.FileSystem,
    path = yield* Path.Path,
    hash = yield* Digest.Digest;
  return Effect.fn("DependencyScope.preview")(function* (
    input: CodeAgentDependencyPreviewInput,
    currentRouteVersion: number,
  ) {
    const [repo] = yield* db<{
      id: string;
      projectId: string;
      version: number;
      folder: string;
      currentVersion: number;
    }>`SELECT repo.id,repo.project_id AS projectId,repo.version,repo.folder,
    COALESCE((SELECT MAX(version) FROM development_route WHERE request_id=req.id),0) AS currentVersion
    FROM development_repository repo JOIN development_request req ON repo.project_id=req.project_id WHERE req.id=${input.requestId} AND repo.id=${input.repositoryId}`;
    if (!repo || repo.currentVersion !== currentRouteVersion)
      return yield* conflict("The request route or selected repository changed.");
    const remote = yield* git(
      vcs,
      repo.folder,
      ["config", "--local", "--get-all", "remote.origin.url"],
      true,
    );
    const repository = githubRepository(remote.stdout.trim());
    if (remote.exitCode !== 0 || remote.stdoutTruncated || !repository)
      return yield* conflict("Choose a registered GitHub origin before confirming dependencies.");
    let folder: string, startSha: string, startBranch: string;
    if (input.start.kind === "branch") {
      startBranch = input.start.branch;
      const local = yield* development.inspect(repo.folder, startBranch);
      folder = local.folder;
      startSha = local.baseSha;
    } else {
      if (input.start.requestId === input.requestId)
        return yield* conflict("Choose a candidate from a different request.");
      const [attempt] = yield* db<{
        id: string;
        result: string;
      }>`SELECT a.id,a.result FROM development_attempt a JOIN development_request r ON r.id=a.request_id WHERE r.project_id=${repo.projectId}
       AND r.id=${input.start.requestId} AND a.kind='author' AND a.route_version=(SELECT MAX(version) FROM development_route WHERE request_id=r.id) AND a.result IS NOT NULL`;
      if (!attempt) return yield* conflict("The selected source request has no current candidate.");
      const { candidate } = yield* decodeCandidate(attempt.result);
      const source = yield* development.executionSnapshot(attempt.id);
      if (
        candidate.repositoryId !== repo.id ||
        candidate.repositoryVersion !== repo.version ||
        source.dirty ||
        source.sha !== candidate.sha ||
        source.workspace !== candidate.worktree
      )
        return yield* conflict(
          "The selected source candidate no longer matches its clean recorded checkout.",
        );
      folder = source.workspace;
      startSha = source.sha;
      startBranch = candidate.branch;
    }
    const compared = yield* compare(
      vcs,
      fs,
      path,
      hash,
      repository,
      folder,
      repo.folder,
      startSha,
      input.targetBranch,
    );
    const fingerprint = yield* digest(
      hash,
      encodeIdentity([
        input.requestId,
        input.expectedVersion,
        repo.id,
        repo.version,
        repository,
        input.start.kind,
        input.start.kind === "branch" ? input.start.branch : input.start.requestId,
        startBranch,
        startSha,
        input.targetBranch,
        compared.targetSha,
        compared.mergeBase,
        compared.diffHash,
      ]),
    );
    return {
      folder,
      preview: {
        ...input,
        repository,
        repositoryVersion: repo.version,
        startBranch,
        startSha,
        ...compared,
        fingerprint,
      } satisfies CodeAgentDependencyPreview,
    };
  });
});
export const verifyCandidate = Effect.fn("DependencyScope.verifyCandidate")(function* (
  vcs: Vcs,
  fs: FileSystem.FileSystem,
  path: Path.Path,
  provider: Digest.Digest["Service"],
  candidate: CodeAgentCandidate,
  repository: string,
) {
  const dep = candidate.dependency;
  if (!dep) return;
  if (!objectId.test(candidate.sha)) return yield* conflict("The candidate commit is invalid.");
  if (
    dep.repository !== repository ||
    dep.startSha !== candidate.baseSha ||
    dep.startBranch !== candidate.baseBranch
  )
    return yield* conflict(
      "The candidate starting point or repository differs from the confirmed scope.",
    );
  const actual = yield* compare(
    vcs,
    fs,
    path,
    provider,
    repository,
    candidate.worktree,
    candidate.worktree,
    dep.startSha,
    dep.targetBranch,
    candidate.sha,
  );
  if (
    actual.targetSha !== dep.targetSha ||
    actual.mergeBase !== dep.mergeBase ||
    actual.diffHash !== dep.diffHash
  )
    return yield* conflict(
      "The delivery target or dependency diff changed. Preview and confirm the new scope.",
    );
});
