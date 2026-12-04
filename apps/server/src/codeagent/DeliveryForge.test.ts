import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { PullRequestProviderRegistry } from "../pullRequest/PullRequestProviderRegistry.ts";
import { SourceControlProviderRegistry } from "../sourceControl/SourceControlProviderRegistry.ts";
import * as Vcs from "../vcs/VcsProcess.ts";
import * as Forge from "./DeliveryForge.ts";
import { DevelopmentGit } from "./DevelopmentGit.ts";

it.live(
  "checks live source and target refs before touching a PR when either branch has moved",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const source = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const remote = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const vcs = yield* Vcs.VcsProcess;
      const git = (cwd: string, ...args: string[]) =>
        vcs.run({ operation: "fixture.git", command: "git", cwd, args });
      const aBranch = "codeagent/" + "1".repeat(32);
      const remoteUrl = "git@github.com:test/fixture.git";
      yield* git(source, "init", "-b", "main");
      yield* git(remote, "init", "--bare");
      const change = Effect.fnUntraced(function* (text: string) {
        yield* fs.writeFileString(source + "/value", text);
        yield* git(source, "add", "value");
        yield* git(
          source,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "commit",
          "-m",
          text,
        );
        return (yield* git(source, "rev-parse", "HEAD")).stdout.trim();
      });
      const baseSha = yield* change("base");
      yield* git(source, "push", remote, "main:refs/heads/main");
      yield* git(source, "checkout", "-b", aBranch);
      const approved = yield* change("approved");
      yield* git(source, "push", remote, "HEAD:refs/heads/" + aBranch);
      const changed = yield* change("advanced");
      yield* git(source, "push", remote, "HEAD:refs/heads/" + aBranch);
      const isolatedGit = Layer.succeed(Vcs.VcsProcess, {
        ...vcs,
        run: (input) =>
          vcs.run({
            ...input,
            args: input.args.map((a) => (a === remoteUrl ? remote : a)),
            env: { ...input.env, GIT_ALLOW_PROTOCOL: "file" },
          }),
      });
      const host = Forge.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            isolatedGit,
            Layer.mock(DevelopmentGit)({}),
            Layer.succeed(PullRequestProviderRegistry, { get: () => null, kinds: [] }),
            Layer.mock(SourceControlProviderRegistry)({ resolveLink: () => undefined }),
          ),
        ),
      );
      const intent: Forge.DeliveryIntent = {
        requestId: "request",
        approval: "decision",
        reportHash: "f".repeat(64),
        receiptIds: ["receipt"],
        repository: "github.com/test/fixture",
        candidate: {
          repositoryId: "fixture",
          repositoryVersion: 1,
          baseBranch: "main",
          baseSha,
          branch: aBranch,
          sha: approved,
          worktree: source,
          summary: "Fixture",
          checks: [],
        },
      };
      yield* Effect.gen(function* () {
        const forge = yield* Forge.DeliveryForge;
        const moved = yield* forge.observePull(intent, 1).pipe(Effect.flip);
        assert.include(moved.message, "source branch has moved");
        yield* git(source, "push", remote, "HEAD:refs/heads/main");
        const changedBase = yield* forge
          .observePull({ ...intent, candidate: { ...intent.candidate, sha: changed } }, 1)
          .pipe(Effect.flip);
        assert.include(changedBase.message, "target branch has moved");
      }).pipe(Effect.provide(host));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Vcs.layer.pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
);
