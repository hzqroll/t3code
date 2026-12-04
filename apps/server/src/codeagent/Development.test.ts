import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CommandId,
  SourceControlProviderKind,
  type CodeAgentDevelopmentCommand,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Option from "effect/Option";
import { matchingBranches } from "./DeliveryForge.ts";
import { verifyCandidate } from "./DependencyScope.ts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig, layerTest as config } from "../config.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { VcsProcess, layer as vcsLayer } from "../vcs/VcsProcess.ts";
import { Workflows } from "../workflows/Workflows.ts";
import * as Database from "./Database.ts";
import * as Development from "./Development.ts";
import * as Access from "./DevelopmentAccess.ts";
import * as Git from "./DevelopmentGit.ts";
import * as Review from "./Review.ts";
import * as Roles from "./RoleProfiles.ts";

it.effect(
  "pins a ready repository, preserves owner route decisions, and records only an independently verified commit",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const checkout = path.join(dir, "source");
      yield* fs.makeDirectory(checkout);
      const profiles = [
        {
          id: "local",
          role: "author" as const,
          instanceId: "local",
          model: "codex",
          executable: "/bin/sh",
          useHostCodex: true,
        },
      ];
      const roleLayer = Layer.mock(Roles.RoleProfiles)({
        list: () => Effect.succeed(profiles),
        resolve: () =>
          Effect.succeed({ ...profiles[0]!, project: dir, policyId: "approved-policy" }),
      });
      const remote = path.join(dir, "origin.git"),
        remoteUrl = "git@github.com:pilot/dependencies.git";
      const isolatedTransport = Layer.effect(
        VcsProcess,
        Effect.map(VcsProcess, (vcs) => ({
          ...vcs,
          run: (input) =>
            input.operation === "codeAgent.dependency.git" && input.args.includes(remoteUrl)
              ? vcs.run({
                  ...input,
                  args: input.args.map((arg) => (arg === remoteUrl ? remote : arg)),
                  env: { ...input.env, GIT_ALLOW_PROTOCOL: "file" },
                })
              : vcs.run(input),
        })),
      ).pipe(Layer.provide(vcsLayer));
      const testLayer = Layer.mergeAll(Development.layer, Access.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(roleLayer, Layer.mock(ProjectService)({}), Review.layer, Git.layer),
        ),
        Layer.provideMerge(
          Layer.merge(
            Database.layerAt(dir),
            NodeSqliteClient.layer({ filename: path.join(dir, "workflow.sqlite") }),
          ),
        ),
        Layer.provideMerge(config(checkout, dir)),
        Layer.provideMerge(isolatedTransport),
      );
      yield* Effect.gen(function* () {
        const db = yield* Database.Database;
        const sql = yield* SqlClient.SqlClient;
        const vcs = yield* VcsProcess;
        const { stateDir } = yield* ServerConfig;
        const workspace = (attempt: string) =>
          path.join(stateDir, "codeagent", "development", attempt, "worktree");
        const service = yield* Development.Development;
        const access = yield* Access.DevelopmentAccess;
        const review = yield* Review.Review;
        const gitSource = (...args: string[]) =>
          vcs.run({ command: "git", cwd: checkout, args, operation: "test.git" });
        yield* gitSource("init", "-b", "main");
        yield* fs.writeFileString(path.join(checkout, "index.html"), "initial");
        yield* gitSource("add", "index.html");
        yield* gitSource(
          "-c",
          "user.name=fixture",
          "-c",
          "user.email=fixture@localhost",
          "commit",
          "-m",
          "baseline",
        );
        yield* fs.writeFileString(path.join(checkout, "index.html"), "owner's uncommitted edit");
        yield* sql`CREATE TABLE workflow_runs(run_id TEXT PRIMARY KEY,workflow TEXT,version INTEGER,idempotency_key TEXT,status TEXT,detail TEXT)`;
        const host = Layer.mock(Workflows)({
          start: (w, _input, options) => {
            const id = options.idempotencyKey;
            return sql`INSERT OR IGNORE INTO workflow_runs VALUES(${"run-" + id},${w},${options.version},${id},'running',NULL)`.pipe(
              Effect.as({ runId: "run-" + id }),
              Effect.orDie,
            );
          },
        });
        const workflow = yield* Effect.service(Workflows).pipe(Effect.provide(host));
        const owner = {
          subject: "one-time-token",
          method: "browser-session-cookie",
          sessionId: AuthSessionId.make("owner"),
          scopes: [AuthOrchestrationOperateScope],
        } as const;
        yield* review.claim(owner, (yield* review.bootstrap()).code);
        const send = (command: CodeAgentDevelopmentCommand) =>
          service.write(owner, command, workflow).pipe(Effect.map((r) => r.id));
        const id = CommandId.make;
        assert.deepEqual((yield* service.read(owner)).projects, []);
        const create = {
          action: "create-project",
          commandId: id("project"),
          name: "Test",
        } as const;
        assert.equal(
          (yield* service
            .write({ ...owner, sessionId: AuthSessionId.make("unpaired") }, create, workflow)
            .pipe(Effect.flip)).reason,
          "owner-required",
        );
        const projectId = yield* send(create);
        assert.equal(yield* send(create), projectId);
        const requestId = yield* send({
          action: "submit",
          commandId: id("requirement"),
          projectId,
          requirement: "Update confirmation button",
        });
        const repositoryId = yield* send({
          action: "save-repository",
          commandId: id("repo"),
          projectId,
          name: "Page",
          folder: checkout,
          baseBranch: "main",
        });
        const other = yield* send({
          action: "save-repository",
          commandId: id("other"),
          projectId,
          name: "Later",
          folder: "",
          baseBranch: "",
        });
        const plan = yield* send({ action: "plan", requestId, profileId: "local" });
        const planThread = yield* service.beforeLaunch(
          "run-" + plan,
          dir,
          "local",
          "codex",
          undefined,
        );
        yield* service.finish(plan, "run-" + plan, planThread.thread, {
          route: "simple",
          repositoryId,
          reason: "One page",
          question: null,
          acceptance: ["The button has a confirmed state."],
        });
        const full = {
          action: "select-route",
          commandId: id("full"),
          requestId,
          expectedVersion: 0,
          route: "full",
          repositoryId,
          note: "Try full",
        } as const;
        yield* send(full);
        assert.match(
          (yield* send({ action: "start-author", requestId, version: 1 }).pipe(Effect.flip))
            .message,
          /Approve the current requirement/,
        );
        assert.match(
          (yield* send({ ...full, commandId: id("stale") }).pipe(Effect.flip)).message,
          /route changed/,
        );
        yield* send({
          ...full,
          commandId: id("simple"),
          expectedVersion: 1,
          route: "simple",
          repositoryId: other,
        });
        assert.match(
          (yield* send({ action: "start-author", requestId, version: 2 }).pipe(Effect.flip))
            .message,
          /local checkout/,
        );
        yield* send({ ...full, commandId: id("ready"), expectedVersion: 2, route: "simple" });
        const author = yield* send({ action: "start-author", requestId, version: 3 });
        assert.equal(yield* send({ action: "start-author", requestId, version: 3 }), author);
        const assigned = workspace(author);
        const thread = yield* service.beforeLaunch(
          "run-" + author,
          assigned,
          "local",
          "codex",
          undefined,
        );
        assert.equal(
          (yield* access.authorWorkspace(thread.thread, "local", assigned)).workspace,
          assigned,
        );
        assert.match(
          (yield* access.authorWorkspace(thread.thread, "local", checkout).pipe(Effect.flip))
            .message,
          /assigned worktree/,
        );
        assert.equal(yield* fs.readFileString(path.join(assigned, "index.html")), "initial");
        assert.match(
          (yield* service
            .finish(author, "run-" + author, thread.thread, {
              outcome: "candidate",
              summary: "Nothing",
              checks: [],
            })
            .pipe(Effect.flip)).message,
          /no committable changes/,
        );
        yield* fs.writeFileString(path.join(assigned, "index.html"), "author's change");
        yield* service.finish(author, "run-" + author, thread.thread, {
          outcome: "candidate",
          summary: "Confirmed feedback",
          checks: ["Inspected the page"],
        });
        const [req] = (yield* service.read(owner)).projects[0]!.requests;
        assert.equal(req!.decisions.length, 3);
        assert.equal(req!.outcomes[0]?.result.outcome, "candidate");
        const result = req!.outcomes[0]?.result;
        if (result?.outcome !== "candidate") return yield* Effect.die("Missing candidate.");
        assert.equal(result.candidate.repositoryId, repositoryId);
        assert.equal(
          (yield* gitSource("rev-parse", "HEAD")).stdout.trim(),
          result.candidate.baseSha,
        );
        assert.notEqual(result.candidate.sha, result.candidate.baseSha);
        assert.equal(
          yield* fs.readFileString(path.join(checkout, "index.html")),
          "owner's uncommitted edit",
        );
        assert.isNull(yield* access.active(thread.thread));
        // Start a second request on the first author's unmerged commit while keeping main as the delivery target.
        yield* gitSource("init", "--bare", remote);
        yield* gitSource("remote", "add", "origin", remoteUrl);
        yield* gitSource("push", remote, "main:refs/heads/main");
        const second = yield* send({
          action: "submit",
          commandId: id("second"),
          projectId,
          requirement: "Reuse the first change",
        });
        const plan2 = yield* send({ action: "plan", requestId: second, profileId: "local" });
        const thread2 = yield* service.beforeLaunch(
          "run-" + plan2,
          dir,
          "local",
          "codex",
          undefined,
        );
        yield* service.finish(plan2, "run-" + plan2, thread2.thread, {
          route: "simple",
          repositoryId,
          reason: "Reuse first candidate",
          question: null,
          acceptance: ["The first change is retained."],
        });
        const input = {
          requestId: second,
          expectedVersion: 0,
          repositoryId,
          start: { kind: "candidate" as const, requestId },
          targetBranch: "main",
        };
        const initial = yield* service.previewDependency(owner, input);
        assert.equal(initial.startSha, result.candidate.sha);
        assert.equal(initial.targetSha, result.candidate.baseSha);
        assert.equal(initial.mergeBase, result.candidate.baseSha);
        assert.deepEqual(initial.files, [{ status: "M", path: "index.html" }]);
        assert.include(initial.patch, "author's change");
        const decide = (fingerprint: string) =>
          send({
            action: "select-route",
            requestId: second,
            expectedVersion: 0,
            commandId: id("second-route"),
            route: "simple",
            repositoryId,
            note: "Accept reviewed first-request changes",
            dependency: { start: input.start, targetBranch: "main", fingerprint },
          });
        const targetTree = path.join(dir, "upstream");
        yield* gitSource("clone", "--branch", "main", remote, targetTree);
        const gitTarget = (...args: string[]) =>
          vcs.run({ cwd: targetTree, command: "git", args, operation: "test.advance" });
        const advance = Effect.fnUntraced(function* (line: string) {
          yield* fs.writeFileString(path.join(targetTree, "target.txt"), line);
          yield* gitTarget("add", "target.txt");
          yield* gitTarget(
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@localhost",
            "commit",
            "-m",
            line,
          );
          yield* gitTarget("push", "origin", "main");
        });
        yield* advance("target moved before selection");
        assert.match(
          (yield* decide(initial.fingerprint).pipe(Effect.flip)).message,
          /comparison changed/,
        );
        const confirmed = yield* service.previewDependency(owner, input);
        assert.notEqual(confirmed.targetSha, confirmed.startSha);
        assert.equal(confirmed.mergeBase, initial.mergeBase);
        yield* decide(confirmed.fingerprint);
        const dependent = yield* send({ action: "start-author", requestId: second, version: 1 });
        const tree = workspace(dependent);
        const agent = yield* service.beforeLaunch(
          "run-" + dependent,
          tree,
          "local",
          "codex",
          undefined,
        );
        assert.equal(yield* fs.readFileString(path.join(tree, "index.html")), "author's change");
        yield* fs.writeFileString(path.join(tree, "second.txt"), "second request");
        yield* service.finish(dependent, "run-" + dependent, agent.thread, {
          outcome: "candidate",
          summary: "Second change",
          checks: [],
        });
        const dependentState = (yield* service.read(owner)).projects[0]!.requests.find(
          (r) => r.id === second,
        )!;
        assert.equal(dependentState.decisions[0]?.dependency?.fingerprint, confirmed.fingerprint);
        const dependentResult = dependentState.outcomes[0]?.result;
        if (dependentResult?.outcome !== "candidate")
          return yield* Effect.die("Missing dependent candidate.");
        const candidate = dependentResult.candidate;
        assert.equal(candidate.baseBranch, result.candidate.branch);
        assert.equal(candidate.baseSha, confirmed.startSha);
        assert.equal(candidate.dependency?.targetBranch, "main");
        const hash = yield* Digest.Digest;
        yield* verifyCandidate(vcs, fs, path, hash, candidate, confirmed.repository);
        const delivery = {
          candidate,
          repository: confirmed.repository,
          requestId: second,
          approval: "local-approval",
          reportHash: "a".repeat(64),
          receiptIds: ["local-evidence"],
        };
        const observed = {
          provider: SourceControlProviderKind.make("github"),
          number: 1,
          title: "Local PR",
          url: "https://" + confirmed.repository + "/pull/1",
          baseRefName: "main",
          headRefName: candidate.branch,
          headSha: candidate.sha,
          state: "open" as const,
          updatedAt: Option.none(),
          headRepositoryNameWithOwner: "pilot/dependencies",
          isCrossRepository: false,
        };
        assert.isTrue(matchingBranches(delivery, observed));
        assert.isFalse(
          matchingBranches(delivery, { ...observed, baseRefName: candidate.baseBranch }),
        );
        yield* advance("target moved after acceptance");
        assert.match(
          (yield* verifyCandidate(vcs, fs, path, hash, candidate, confirmed.repository).pipe(
            Effect.flip,
          )).message,
          /target or dependency diff changed/,
        );
        yield* send({ ...full, commandId: id("dependency"), expectedVersion: 3, route: "simple" });
        const upgrade = yield* send({ action: "start-author", requestId, version: 4 });
        const next = workspace(upgrade);
        const nextThread = yield* service.beforeLaunch(
          "run-" + upgrade,
          next,
          "local",
          "codex",
          undefined,
        );
        yield* service.finish(upgrade, "run-" + upgrade, nextThread.thread, {
          outcome: "upgrade",
          reason: "Needs the second repository",
        });
        assert.equal(
          (yield* service.read(owner)).projects[0]?.requests[0]?.outcomes.filter(
            (x) => x.result.outcome === "upgrade",
          ).length,
          1,
        );
        const [noCommit] = yield* db<{
          result: string;
        }>`SELECT result FROM development_attempt WHERE id=${upgrade}`;
        assert.notInclude(noCommit!.result, "sha");
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
