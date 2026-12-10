import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CodeAgentAuthorResult,
  CommandId,
  ThreadId,
  MessageId,
  SourceControlProviderKind,
  type CodeAgentDevelopmentCommand,
  type Project,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { matchingBranches } from "./DeliveryForge.ts";
import { verifyCandidate } from "./DependencyScope.ts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig, layerTest as config } from "../config.ts";
import { checkOutput } from "../orchestration-v2/runOutput.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { VcsProcess, layer as vcsLayer } from "../vcs/VcsProcess.ts";
import { jsonSchemaOf } from "../workflows/workflow.ts";
import { Workflows } from "../workflows/Workflows.ts";
import * as Database from "./Database.ts";
import * as Development from "./Development.ts";
import * as Access from "./DevelopmentAccess.ts";
import * as Git from "./DevelopmentGit.ts";
import * as Review from "./Review.ts";
import * as Roles from "./RoleProfiles.ts";
import * as Stages from "./StageDispatch.ts";
import * as StageAccess from "./StageAccess.ts";
import { discoverProjects } from "./KnowledgeVaultFiles.ts";
import { ROLE_THREAD_PREFIX } from "./roleIsolation.ts";

const decodeAuthorResult = Schema.decodeEffect(CodeAgentAuthorResult);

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
        {
          id: "review-local",
          role: "reviewer" as const,
          instanceId: "review-local",
          model: "review-model",
          executable: "/bin/sh",
        },
      ];
      const roleLayer = Layer.mock(Roles.RoleProfiles)({
        list: () => Effect.succeed(profiles),
        resolve: (id, role) => {
          const profile = profiles.find((profile) => profile.id === id && profile.role === role);
          if (!profile) return Effect.fail(new Stages.StageError({ message: "Unknown profile" }));
          return Effect.succeed({ ...profile, project: dir, policyId: "approved-policy" });
        },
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
      const testLayer = Layer.mergeAll(Development.layer, Access.layer, StageAccess.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            roleLayer,
            Layer.mock(ProjectService)({
              bootstrap: () => Effect.succeed({ project: {} as Project, created: false }),
            }),
            Review.layer,
            Git.layer,
            Stages.layer,
          ),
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
        const reviewerAccess = yield* StageAccess.StageAccess;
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
        yield* gitSource("remote", "add", "origin", remoteUrl);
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
        assert.equal(
          (yield* service.readKnowledge(owner, projectId)).status,
          "waiting-for-project-directory",
        );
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
        const vault = path.join(checkout, "工程知识库");
        assert.equal((yield* service.readKnowledge(owner, projectId)).rootPath, vault);
        const otherProject = yield* send({
          ...create,
          commandId: id("another-project"),
          knowledgePath: vault,
        });
        const otherCheckout = path.join(dir, "other-source");
        yield* gitSource("clone", "--no-local", "--branch", "main", checkout, otherCheckout);
        yield* send({
          action: "save-repository",
          commandId: id("another-repo"),
          projectId: otherProject,
          name: "Other page",
          folder: otherCheckout,
          baseBranch: "main",
        });
        const baseSha = (yield* gitSource("rev-parse", "HEAD")).stdout.trim();
        const writeCard = (
          relative: string,
          key: string,
          body: string,
          scope: "project" | "global",
          required?: string,
          applicability = "Confirmation button",
        ) =>
          fs.writeFileString(
            path.join(vault, relative, key + ".md"),
            [
              "---",
              "codeagent-id: " + key,
              "scope: " + scope,
              "category: " + (scope === "project" ? "acceptance-rule" : "verification-recovery"),
              "decisionUse: Verify " + applicability,
              "applicability: " + applicability,
              "source: Owner baseline",
              "status: approved",
              ...(required ? ["requiredCommit: " + required] : []),
              "---",
              "",
              body,
              "",
            ].join("\n"),
          );
        const adopt = Effect.fnUntraced(function* (
          project: string,
          key: string,
          commandId: string,
        ) {
          const state = yield* service.writeKnowledge(owner, {
            action: "sync",
            commandId: id("sync-" + commandId),
            projectId: project,
          });
          const revision = state.revisions.find((entry) => entry.key === key);
          if (!revision) return yield* Effect.die("Missing reviewable Markdown change: " + key);
          const command = {
            projectId: project,
            commandId: id(commandId),
            action: "decide-revision",
            decision: "approve",
            revisionId: revision.id,
            contentHash: revision.contentHash,
          } as const;
          const approved = yield* service.writeKnowledge(owner, command);
          assert.deepEqual(
            (yield* service.writeKnowledge(owner, command)).available,
            approved.available,
          );
        });
        const projectFolders = yield* Effect.promise(() => discoverProjects(vault));
        const projectVault = projectFolders.find((folder) => folder.projectId === projectId)?.path;
        const otherVault = projectFolders.find((folder) => folder.projectId === otherProject)?.path;
        if (!projectVault || !otherVault) return yield* Effect.die("Missing project directories");
        yield* writeCard(
          projectVault,
          "confirmation-rule",
          "Confirmation version one",
          "project",
          baseSha,
        );
        yield* writeCard(
          otherVault,
          "other-confirmation",
          "Other project's secret confirmation",
          "project",
        );
        yield* writeCard(
          projectVault,
          "blocked-confirmation",
          "Unverified confirmation",
          "project",
          "a".repeat(40),
        );
        yield* writeCard(
          "通用知识",
          "global-confirmation",
          "Shared confirmation guidance",
          "global",
        );
        yield* writeCard(
          "通用知识",
          "migration-check",
          "Database migration diagnostic",
          "global",
          undefined,
          "Database schema migrations",
        );
        assert.deepEqual((yield* service.readKnowledge(owner, projectId)).revisions, []);
        yield* TestClock.adjust(Development.KNOWLEDGE_VAULT_SYNC_INTERVAL);
        const discovered = yield* service.readKnowledge(owner, projectId);
        assert.deepEqual(discovered.available, []);
        assert.isTrue(discovered.revisions.some((entry) => entry.key === "confirmation-rule"));
        assert.deepEqual(yield* service.publishedKnowledge(projectId), {
          rootPath: vault,
          status: discovered.status,
          available: [],
        });
        assert.deepEqual(
          (yield* service.knowledgeProjects()).find((item) => item.id === projectId),
          { id: projectId, name: "Test" },
        );
        const unpaired = { ...owner, sessionId: AuthSessionId.make("unpaired") };
        assert.equal(
          (yield* service
            .writeKnowledge(unpaired, { action: "sync", commandId: id("unpaired-sync"), projectId })
            .pipe(Effect.flip)).reason,
          "owner-required",
        );
        yield* adopt(projectId, "confirmation-rule", "approve-knowledge");
        yield* adopt(projectId, "blocked-confirmation", "approve-blocked");
        yield* adopt(otherProject, "other-confirmation", "approve-other");
        yield* adopt(otherProject, "global-confirmation", "approve-global");
        yield* adopt(otherProject, "migration-check", "approve-unrelated");
        assert.sameMembers(
          (yield* service.publishedKnowledge(projectId)).available.map((item) => item.key),
          ["confirmation-rule", "blocked-confirmation", "global-confirmation", "migration-check"],
        );
        const alias = yield* send({
          ...create,
          commandId: id("alias-project"),
          knowledgePath: vault,
        });
        assert.deepEqual(
          (yield* service.readKnowledge(owner, alias)).available.map((item) => item.scope),
          ["global", "global"],
        );
        const aliasCheckout = path.join(dir, "alias-source");
        yield* gitSource("clone", "--no-local", "--branch", "main", checkout, aliasCheckout);
        yield* vcs.run({
          command: "git",
          cwd: aliasCheckout,
          operation: "test.git",
          args: ["remote", "set-url", "origin", "https://github.com/Pilot/Dependencies.git"],
        });
        const aliasRepository = yield* send({
          action: "save-repository",
          commandId: id("alias-repository"),
          projectId: alias,
          name: "Alias page",
          folder: aliasCheckout,
          baseBranch: "main",
        });
        const aliasKnowledge = yield* service.readKnowledge(owner, alias);
        assert.deepEqual(aliasKnowledge.revisions, []);
        assert.deepEqual(
          aliasKnowledge.available
            .filter((item) => item.scope === "project")
            .map((item) => item.key),
          ["blocked-confirmation", "confirmation-rule"],
        );
        const aliasRequest = yield* send({
          action: "submit",
          commandId: id("alias-requirement"),
          projectId: alias,
          requirement: "Update confirmation button in the second checkout",
        });
        const aliasPlan = yield* send({
          action: "plan",
          requestId: aliasRequest,
          profileId: "local",
        });
        const aliasRun = "run-" + aliasPlan;
        assert.include(
          (yield* service.resolve(aliasPlan, aliasRun)).brief,
          "Confirmation version one",
        );
        const aliasThread = yield* service.beforeLaunch(aliasRun, dir, "local", "codex", undefined);
        yield* service.finish(aliasPlan, aliasRun, aliasThread.thread, {
          route: "simple",
          repositoryId: aliasRepository,
          reason: "One page in matched checkout",
          question: null,
          acceptance: ["The confirmation changes the button label."],
        });
        yield* send({
          action: "select-route",
          commandId: id("alias-route"),
          requestId: aliasRequest,
          expectedVersion: 0,
          route: "simple",
          repositoryId: aliasRepository,
          note: "Matched project route",
        });
        const plan = yield* send({ action: "plan", requestId, profileId: "local" });
        const planning = yield* service.resolve(plan, "run-" + plan);
        assert.include(planning.brief, "Confirmation version one");
        assert.include(planning.brief, "Shared confirmation guidance");
        assert.notInclude(planning.brief, "Unverified confirmation");
        assert.notInclude(planning.brief, "secret confirmation");
        assert.notInclude(planning.brief, "migration diagnostic");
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
          knowledgeCitations: [
            {
              reference: "project/confirmation-rule@1",
              use: "Set the confirmation acceptance check.",
            },
          ],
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
        const pinnedConfirmation = (req: string, version: number) => db<{ id: string }>`SELECT a.id
          FROM governance_snapshot_entry e JOIN governance_asset a ON a.id=e.proposal_id
          WHERE e.request_id=${req} AND e.route_version=${version} AND a.asset_key='confirmation-rule'`;
        assert.lengthOf(yield* pinnedConfirmation(requestId, 3), 1);
        assert.deepEqual(
          yield* pinnedConfirmation(aliasRequest, 1),
          yield* pinnedConfirmation(requestId, 3),
        );
        const approvedBefore = yield* service.readKnowledge(owner, projectId);
        const approvedPath = approvedBefore.available.find(
          (entry) => entry.key === "confirmation-rule",
        )?.path;
        if (approvedPath == null) return yield* Effect.die("Missing approved Markdown path");
        const filename = path.join(vault, approvedPath);
        const approvedText = yield* fs.readFileString(filename);
        yield* fs.writeFileString(
          filename,
          approvedText.replace("Confirmation version one", "Confirmation version two"),
        );
        yield* adopt(alias, "confirmation-rule", "approve-knowledge-v2");
        const originalResync = yield* service.writeKnowledge(owner, {
          action: "sync",
          commandId: id("original-resync"),
          projectId,
        });
        assert.deepEqual(originalResync.revisions, []);
        const newRelease = originalResync.available.find(
          (item) => item.key === "confirmation-rule",
        );
        assert.equal(newRelease?.version, 2);
        assert.equal(newRelease?.path, approvedPath);
        assert.include(newRelease?.content.body ?? "", "Confirmation version two");
        const aliasResync = yield* service.writeKnowledge(owner, {
          action: "sync",
          commandId: id("alias-resync"),
          projectId: alias,
        });
        assert.deepEqual(aliasResync.revisions, []);
        assert.deepEqual(
          aliasResync.available.find((item) => item.key === "confirmation-rule"),
          newRelease,
        );
        const author = yield* send({ action: "start-author", requestId, version: 3 });
        assert.equal(yield* send({ action: "start-author", requestId, version: 3 }), author);
        const assigned = workspace(author);
        const authorInput = yield* service.resolve(author, "run-" + author);
        assert.include(authorInput.brief, "Confirmation version one");
        assert.notInclude(authorInput.brief, "Confirmation version two");
        assert.notInclude(authorInput.brief, "Unverified confirmation");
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
        const submission = {
          outcome: "candidate",
          summary: "Confirmed feedback",
          checks: ["Inspected the page"],
        } as const;
        const suggestion = {
          body: "Confirmation changes the button label in place",
          capture: {
            category: "acceptance-rule",
            decisionUse: "Decide whether the confirmation succeeded",
            applicability: "The confirmation button on the updated page",
          },
        } as const;
        const suggested = { ...submission, knowledgeSuggestions: [suggestion] };
        const outputSchema = jsonSchemaOf(CodeAgentAuthorResult, true);
        const submit = (value: unknown) => checkOutput(outputSchema, JSON.stringify(value));
        assert.isTrue(Result.isSuccess(yield* submit(submission)));
        assert.isTrue(Result.isSuccess(yield* submit(suggested)));
        assert.isTrue(
          Result.isFailure(
            yield* submit({
              ...suggested,
              knowledgeSuggestions: [
                {
                  ...suggestion,
                  capture: { ...suggestion.capture, category: "verification-recovery" },
                },
              ],
            }),
          ),
        );
        assert.isTrue(
          Result.isFailure(
            yield* submit({
              ...suggested,
              knowledgeSuggestions: Array.from({ length: 4 }, () => suggestion),
            }),
          ),
        );
        assert.isTrue(
          Result.isFailure(
            yield* submit({
              outcome: "upgrade",
              reason: "Needs a second repository",
              knowledgeSuggestions: [suggestion],
            }),
          ),
        );
        const authorOutput = yield* decodeAuthorResult(suggested);
        assert.match(
          (yield* service
            .finish(author, "run-" + author, thread.thread, authorOutput)
            .pipe(Effect.flip)).message,
          /no committable changes/,
        );
        assert.deepEqual((yield* service.read(owner)).projects[0]!.requests[0]!.outcomes, []);
        yield* fs.writeFileString(path.join(assigned, "index.html"), "author's change");
        yield* service.finish(author, "run-" + author, thread.thread, authorOutput);
        yield* service.finish(author, "run-" + author, thread.thread, submission);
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
          (yield* vcs.run({
            command: "git",
            args: ["rev-parse", "HEAD"],
            cwd: assigned,
            operation: "test.git",
          })).stdout.trim(),
          result.candidate.sha,
        );
        assert.deepEqual(result.candidate.knowledgeSuggestions, [suggestion]);
        const { items: drafts } = yield* service.captureList(owner, {
          projectId,
          requestId,
          attemptId: author,
          kind: "author",
        });
        assert.lengthOf(drafts, 1);
        assert.equal(drafts[0]!.source.commit, result.candidate.sha);
        assert.equal(
          (yield* service.captureGet(owner, { projectId, draftId: drafts[0]!.id })).content
            .decisionUse,
          suggestion.capture.decisionUse,
        );
        assert.equal(
          (yield* service.captureAuthor(owner, {
            projectId,
            requestId,
            attemptId: author,
            suggestionIndex: 0,
          })).id,
          drafts[0]!.id,
        );
        assert.lengthOf((yield* service.captureList(owner, { projectId })).items, 1);
        assert.equal(
          (yield* Effect.flip(service.captureProposals(unpaired, { projectId }))).reason,
          "owner-required",
        );
        assert.equal(
          (yield* Effect.flip(service.captureList(unpaired, { projectId }))).reason,
          "owner-required",
        );
        assert.equal(
          (yield* Effect.flip(service.captureGet(unpaired, { projectId, draftId: drafts[0]!.id })))
            .reason,
          "owner-required",
        );
        assert.equal(
          (yield* Effect.flip(
            service.captureReceipt(unpaired, { projectId, commandId: id("missing") }),
          )).reason,
          "owner-required",
        );

        assert.lengthOf(yield* db`SELECT id FROM governance_asset`, 6);
        const reviewAttempt = yield* send({
          action: "start-reviewer",
          requestId,
          version: 3,
          profileId: "review-local",
        });
        const reviewRun = "run-" + reviewAttempt;
        const reviewInput = yield* reviewerAccess.assignment(reviewAttempt, reviewRun);
        assert.include(reviewInput.brief, "Confirmation version one");
        assert.notInclude(reviewInput.brief, "Confirmation version two");
        assert.include(reviewInput.brief, result.candidate.sha);
        assert.include(reviewInput.brief, "author's change");
        const reviewerThread = yield* reviewerAccess.beforeLaunch(
          reviewRun,
          ROLE_THREAD_PREFIX + "review-test",
          dir,
          "review-local",
          "review-model",
        );
        const report = {
          summary: "Reviewed candidate",
          findings: [],
          knowledgeCitations: [
            {
              reference: "project/confirmation-rule@1",
              use: "Checked the version-specific confirmation rule.",
            },
          ],
        };
        yield* reviewerAccess.finish(reviewAttempt, reviewRun, reviewerThread, report);
        const replay = (yield* service.read(owner)).projects[0]!.requests[0]!.attempts;
        assert.deepEqual(replay.find((task) => task.id === reviewAttempt)?.review, report);
        assert.deepEqual(
          replay.find((task) => task.id === reviewAttempt)?.knowledge?.cited,
          report.knowledgeCitations,
        );
        assert.lengthOf(replay.find((task) => task.id === author)?.knowledge?.provided ?? [], 2);
        assert.deepEqual(replay.find((task) => task.id === author)?.knowledge?.cited, []);
        assert.lengthOf(replay.find((task) => task.id === plan)?.knowledge?.cited ?? [], 1);
        assert.equal(
          yield* fs.readFileString(path.join(checkout, "index.html")),
          "owner's uncommitted edit",
        );
        assert.isNull(yield* access.active(thread.thread));
        // Start a second request on the first author's unmerged commit while keeping main as the delivery target.
        yield* gitSource("init", "--bare", remote);
        yield* gitSource("push", remote, "main:refs/heads/main");
        const second = yield* send({
          action: "submit",
          commandId: id("second"),
          projectId,
          requirement: "Reuse the first confirmation button change",
        });
        const plan2 = yield* send({ action: "plan", requestId: second, profileId: "local" });
        assert.include(
          (yield* service.resolve(plan2, "run-" + plan2)).brief,
          "Confirmation version two",
        );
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
        assert.isUndefined(candidate.knowledgeSuggestions);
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
        assert.notInclude(noCommit!.result, "knowledgeSuggestions");

        yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, deleted_at TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_messages(thread_id TEXT, message_id TEXT, payload_json TEXT, role TEXT, streaming INTEGER, updated_at TEXT)`;
        yield* sql`CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT, deleted_at TEXT)`;
        const ref = {
          threadId: ThreadId.make("receipt-origin"),
          messageId: MessageId.make("receipt-message"),
        };
        const excerpt = "Keep the original signing date.";
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES(${ref.threadId},'host-project',NULL)`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES(${ref.threadId},${ref.messageId},${JSON.stringify({ text: excerpt })},'assistant',0,'2026-12-09')`;
        const source = yield* service.chatSource(owner, ref);
        const shared = yield* service.chatShare(owner, {
          ...ref,
          projectId,
          start: 0,
          sourceHash: source.sourceHash,
          excerpt,
          publicSource: "Signed delivery",
        });
        const query = { threadId: ref.threadId, messageIds: [ref.messageId] };
        assert.deepEqual(
          (yield* service.chatReceipts(owner, query)).map((r) => r.kind),
          ["draft"],
        );
        const edited = yield* service.captureWrite(owner, {
          action: "edit",
          commandId: id("edit-chat-receipt"),
          projectId,
          draftId: shared.id,
          expectedRevision: shared.revision,
          content: {
            ...shared.content,
            applicability: "An archived receipt",
            decisionUse: "Set the date",
          },
        });
        yield* service.captureWrite(owner, {
          action: "approve",
          commandId: id("approve-chat-receipt"),
          projectId,
          draftId: edited.id,
          expectedRevision: edited.revision,
          reviewedHash: edited.reviewedHash,
          confirm: true,
        });
        assert.deepEqual(yield* service.chatReceipts(owner, query), []);
        const reader = {
          ...unpaired,
          scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
        };
        assert.deepEqual(
          (yield* service.chatReceipts(reader, query)).map((r) => r.kind),
          ["published"],
        );
        assert.deepEqual(
          yield* service.chatReceipts({ ...reader, scopes: [AuthOrchestrationReadScope] }, query),
          [],
        );
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
