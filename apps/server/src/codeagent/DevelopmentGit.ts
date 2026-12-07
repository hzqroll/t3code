import { CodeAgentDependencyBinding } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";
import { StageError } from "./StageDispatch.ts";

export const DevelopmentRepositorySnapshot = Schema.Struct({
  id: Schema.String,
  version: Schema.Int,
  folder: Schema.String,
  baseBranch: Schema.String,
  baseSha: Schema.String,
  dependency: Schema.optionalKey(CodeAgentDependencyBinding),
});
export type DevelopmentRepositorySnapshot = typeof DevelopmentRepositorySnapshot.Type;
const fail = (message: string) => new StageError({ message });
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const process = yield* VcsProcess;

  const git = (cwd: string, args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    process
      .run({
        operation: "codeAgent.development.git",
        command: "git",
        cwd,
        args: ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
        env: {
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_INDEX_FILE: undefined,
          GIT_CONFIG_COUNT: "0",
          GIT_CONFIG_PARAMETERS: undefined,
          GIT_ALLOW_PROTOCOL: "file",
        },
        allowNonZeroExit,
        timeoutMs: 120_000,
      })
      .pipe(Effect.mapError(() => fail("Git could not prepare or verify the assigned worktree.")));

  const inspect = Effect.fn("DevelopmentGit.inspect")(
    function* (folder: string, branch: string) {
      if (!folder || !branch) return yield* fail("Enter the local checkout and base branch.");
      if (!path.isAbsolute(folder))
        return yield* fail("Use an absolute path to the local checkout.");
      const local = yield* fs
        .realPath(folder)
        .pipe(Effect.mapError(() => fail("The local checkout is unavailable.")));
      const top = yield* git(local, ["rev-parse", "--show-toplevel"], true);
      if (top.exitCode !== 0 || (yield* fs.realPath(top.stdout.trim())) !== local)
        return yield* fail("The path must be the root of a Git checkout.");
      const ref = "refs/heads/" + branch;
      if ((yield* git(local, ["check-ref-format", ref], true)).exitCode !== 0)
        return yield* fail("Enter a valid branch name.");
      const out = yield* git(local, ["show-ref", "--verify", "--hash", ref], true);
      const sha = out.stdout.trim();
      if (out.exitCode !== 0 || !objectId.test(sha))
        return yield* fail("The selected base branch is unavailable in the local checkout.");
      return { folder: local, baseSha: sha };
    },
    Effect.mapError((error) =>
      error._tag === "CodeAgentStageError" ? error : fail("The local checkout is unavailable."),
    ),
  );

  const contains = Effect.fn("DevelopmentGit.contains")(
    function* (folder: string, ancestor: string, baseline: string) {
      if (!objectId.test(ancestor) || !objectId.test(baseline)) return false;
      return (
        (yield* git(
          folder,
          ["--no-replace-objects", "merge-base", "--is-ancestor", ancestor, baseline],
          true,
        )).exitCode === 0
      );
    },
    Effect.orElseSucceed(() => false),
  );

  const paths = Effect.fn("DevelopmentGit.paths")(function* (id: string) {
    if (!/^[0-9a-f]{32}$/.test(id)) return yield* fail("Invalid worktree assignment.");
    const base = path.join(yield* fs.realPath(config.stateDir), "codeagent", "development");
    const root = path.join(base, id);
    const workspace = path.join(root, "worktree");
    const repository = path.join(root, "repository.git");
    return {
      base,
      root,
      workspace,
      repository,
      gitDir: path.join(repository, "worktrees", "worktree"),
      branch: "codeagent/" + id,
    };
  });

  const verify = Effect.fn("DevelopmentGit.verify")(function* (id: string) {
    const work = yield* paths(id);
    for (const folder of [work.base, work.root, work.repository, work.workspace, work.gitDir]) {
      if ((yield* fs.realPath(folder)) !== folder)
        return yield* fail("The assigned worktree has an unexpected path.");
    }
    const pointer = path.join(work.workspace, ".git");
    if (
      (yield* fs.realPath(pointer)) !== pointer ||
      (yield* fs.readFileString(pointer)).trim() !== `gitdir: ${work.gitDir}`
    )
      return yield* fail("The assigned worktree's Git metadata no longer matches.");
    const args = ["--git-dir", work.gitDir, "--work-tree", work.workspace];
    const branch = (yield* git(work.workspace, [
      ...args,
      "symbolic-ref",
      "--short",
      "HEAD",
    ])).stdout.trim();
    if (branch !== work.branch) return yield* fail("The assigned worktree switched branches.");
    return {
      ...work,
      git: (argv: ReadonlyArray<string>, allowFailure = false) =>
        git(work.workspace, [...args, ...argv], allowFailure),
    };
  });

  const prepare = Effect.fn("DevelopmentGit.prepare")(function* (
    id: string,
    snapshot: DevelopmentRepositorySnapshot,
  ) {
    const work = yield* paths(id);
    for (const folder of [work.base, work.root]) {
      yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
      if ((yield* fs.realPath(folder)) !== folder)
        return yield* fail("The assigned worktree has an unexpected path.");
    }
    if (!(yield* fs.exists(path.join(work.workspace, ".git")))) {
      if ((yield* fs.realPath(snapshot.folder)) !== snapshot.folder)
        return yield* fail("The selected checkout has moved.");
      if (!objectId.test(snapshot.baseSha)) return yield* fail("Invalid pinned baseline commit.");
      yield* git(work.root, [
        "init",
        "--bare",
        "--template=",
        "--object-format=" + (snapshot.baseSha.length === 40 ? "sha1" : "sha256"),
        work.repository,
      ]);
      yield* git(work.root, [
        "--git-dir",
        work.repository,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--",
        snapshot.folder,
        snapshot.baseSha,
      ]);
      yield* git(work.root, [
        "--git-dir",
        work.repository,
        "worktree",
        "add",
        "-b",
        work.branch,
        "--",
        work.workspace,
        snapshot.baseSha,
      ]);
    }
    const verified = yield* verify(id);
    if (
      (yield* verified.git(["merge-base", "--is-ancestor", snapshot.baseSha, "HEAD"], true))
        .exitCode !== 0
    )
      return yield* fail("The assigned worktree no longer contains the pinned baseline.");
    return verified.workspace;
  });

  const commit = Effect.fn("DevelopmentGit.commit")(function* (
    id: string,
    snapshot: DevelopmentRepositorySnapshot,
  ) {
    const work = yield* verify(id);
    const head = () => work.git(["rev-parse", "HEAD"]).pipe(Effect.map((out) => out.stdout.trim()));
    let sha = yield* head();
    if (sha === snapshot.baseSha) {
      yield* work.git(["add", "--all", "--", "."]);
      const staged = yield* work.git(["diff", "--cached", "--quiet"], true);
      if (staged.exitCode !== 1)
        return yield* fail("The author has no committable changes in the assigned worktree.");
      const entries = yield* work.git(["diff", "--cached", "--raw", "--no-renames"]);
      if (entries.stdoutTruncated || /^:\d{6} 160000 /mu.test(entries.stdout))
        return yield* fail("The change contains an embedded repository or an unreadable index.");
      yield* work.git([
        "-c",
        "user.name=codeAgent",
        "-c",
        "user.email=codeagent@localhost",
        "commit",
        "--no-gpg-sign",
        "-m",
        "Implement approved codeAgent requirement",
      ]);
      sha = yield* head();
    }
    const lineage = (yield* work.git(["rev-list", "--parents", "-n", "1", sha])).stdout.trim();
    const status = yield* work.git(["status", "--porcelain=v1", "--untracked-files=all"]);
    if (
      !objectId.test(sha) ||
      lineage !== `${sha} ${snapshot.baseSha}` ||
      status.stdout.trim() !== ""
    )
      return yield* fail("The candidate must be one clean commit directly on the pinned baseline.");
    return { worktree: work.workspace, branch: work.branch, sha };
  });
  const executionSnapshot = Effect.fn("DevelopmentGit.executionSnapshot")(function* (id: string) {
    const work = yield* verify(id);
    const [head, tree, status] = yield* Effect.all(
      [
        work.git(["rev-parse", "HEAD"]),
        work.git(["rev-parse", "HEAD^{tree}"]),
        work.git(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]),
      ],
      { concurrency: 3 },
    );
    return {
      workspace: work.workspace,
      sha: head.stdout.trim(),
      tree: tree.stdout.trim(),
      dirty: status.stdout !== "" || status.stdoutTruncated,
    };
  });

  const archiveBuild = Effect.fn("DevelopmentGit.archiveBuild")(function* (
    id: string,
    sha: string,
    output: string,
  ) {
    if (!objectId.test(sha)) return yield* fail("Invalid candidate commit.");
    const work = yield* verify(id);
    const tree = (yield* work.git(["rev-parse", sha + "^{tree}"])).stdout.trim();
    if (!objectId.test(tree)) return yield* fail("The candidate tree is unavailable.");
    yield* work.git(["archive", "--format=zip", "--output=" + output, sha]);
    return { sha, tree };
  });
  const reviewPatch = Effect.fn("DevelopmentGit.reviewPatch")(function* (
    id: string,
    baseSha: string,
    sha: string,
  ) {
    if (!objectId.test(baseSha) || !objectId.test(sha))
      return yield* fail("Invalid candidate commit.");
    const work = yield* verify(id);
    const lineage = yield* work.git(["rev-list", "--parents", "-n", "1", sha]);
    if (lineage.stdout.trim() !== `${sha} ${baseSha}`)
      return yield* fail("The review candidate no longer matches its pinned baseline.");
    const diff = yield* work.git(["diff", "--no-ext-diff", "--no-textconv", baseSha, sha, "--"]);
    return {
      workspace: work.workspace,
      patch: diff.stdout.slice(0, 20_000),
      truncated: diff.stdoutTruncated || diff.stdout.length > 20_000,
    };
  });
  return {
    inspect,
    contains,
    prepare,
    verify,
    commit,
    executionSnapshot,
    archiveBuild,
    reviewPatch,
  };
});

export class DevelopmentGit extends Context.Service<DevelopmentGit, Effect.Success<typeof make>>()(
  "t3/codeagent/DevelopmentGit",
) {}
export const layer = Layer.effect(DevelopmentGit, make);
