import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  fixtureApplication,
  fixtureBuild,
  fixtureTest,
} from "./CandidateApplicationFixture.test-support.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CommandId,
  type CodeAgentGovernanceCommand,
} from "@t3tools/contracts";
import { FetchHttpClient } from "effect/http";
import * as Effect from "effect/Effect";
import * as EffectConfig from "effect/Config";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { chromium } from "playwright-core";
import { expect } from "vite-plus/test";
import * as Config from "../config.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as Vcs from "../vcs/VcsProcess.ts";
import * as Browser from "./CandidateBrowserCheck.ts";
import * as Validation from "./CandidateValidation.ts";
import * as Database from "./Database.ts";
import * as Git from "./DevelopmentGit.ts";
import * as Gov from "./Governance.ts";
import {
  approvedFullBrief,
  captureAssetSnapshot,
  minimumGovernanceRounds,
  selectedGovernanceCases,
} from "./GovernanceBaseline.ts";
import * as Review from "./Review.ts";
import * as Site from "./StaticCandidateSite.ts";

const encodeProfile = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

type Action = CodeAgentGovernanceCommand extends infer C
  ? C extends CodeAgentGovernanceCommand
    ? Omit<C, "requestId" | "routeVersion" | "commandId">
    : never
  : never;

it.live(
  "returns and approves both documents, pins releases across requests, and replays a real regression case",
  ({ annotate }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scratch = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = path.join(scratch, "source");
      yield* fs.makeDirectory(source);
      const executable = yield* EffectConfig.String("T3_CODEAGENT_TEST_CHROME").pipe(
        EffectConfig.withDefault(chromium.executablePath()),
      );
      const chrome = Layer.succeed(PreviewBrowser.PreviewBrowser, {
        executable: Effect.succeed(executable),
        installed: Effect.succeedSome(executable),
      });
      const live = Gov.layer.pipe(
        Layer.provideMerge(Validation.layer),
        Layer.provide(Browser.layer.pipe(Layer.provide(Layer.merge(Site.layer, chrome)))),
        Layer.provideMerge(Layer.merge(Review.layer, Git.layer)),
        Layer.provideMerge(Database.layer),
        Layer.provideMerge(Config.layerTest(source, scratch)),
        Layer.provideMerge(Vcs.layer),
      );
      const evidence = yield* Effect.gen(function* () {
        const db = yield* Database.Database,
          review = yield* Review.Review,
          git = yield* Git.DevelopmentGit,
          vcs = yield* Vcs.VcsProcess,
          service = yield* Gov.Governance;
        const validation = yield* Validation.CandidateValidation;
        const owner = {
          subject: "one-time-token",
          method: "browser-session-cookie",
          sessionId: AuthSessionId.make("owner"),
          scopes: [AuthOrchestrationOperateScope],
        } as const;
        yield* review.claim(owner, (yield* review.bootstrap()).code);
        const sourceGit = (...args: string[]) =>
          vcs.run({ command: "git", args, cwd: source, operation: "test.git" });
        yield* sourceGit("init", "-b", "main");
        yield* fs.writeFileString(
          path.join(source, "index.html"),
          '<button id="go" onclick="this.disabled=true;this.textContent=\'Done\'">Run</button>',
        );
        for (const [name, content] of Object.entries({
          "app.mjs": fixtureApplication,
          "build.mjs": fixtureBuild,
          "test.mjs": fixtureTest,
        })) {
          yield* fs.writeFileString(path.join(source, name), content);
        }
        yield* sourceGit("add", ".");
        yield* sourceGit(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "commit",
          "-m",
          "initial",
        );
        const { baseSha } = yield* git.inspect(source, "main");
        yield* db`INSERT INTO development_project VALUES('project','UI')`;
        yield* db`INSERT INTO development_repository VALUES('ui','project',1,'UI',${source},'main')`;
        const create = Effect.fnUntraced(function* (id: string, version: number) {
          const attempt = version.toString(16).padStart(32, "0");
          const repo = { id: "ui", version: 1, folder: source, baseBranch: "main", baseSha };
          const work = yield* git.prepare(attempt, repo);
          yield* fs.writeFileString(
            path.join(work, "acceptance.md"),
            "Uses project/rules@1 for " + id,
          );
          const candidate = {
            repositoryId: "ui",
            repositoryVersion: 1,
            baseBranch: "main",
            baseSha,
            ...(yield* git.commit(attempt, repo)),
            summary: "Change",
            checks: [],
          };
          yield* db`INSERT INTO development_request VALUES(${id},'project','Confirm',1)`;
          yield* db`INSERT INTO development_route VALUES(${id},1,'full','ui','',1,${owner.subject},${owner.sessionId})`;
          yield* captureAssetSnapshot(db, id, 1, "project", 1, owner.sessionId, "Initial baseline");
          yield* db`INSERT INTO development_attempt(id,request_id,kind,route_version,profile_id,instance_id,model,policy_id,result) VALUES(${attempt},${id},'author',1,'fixture','fixture','fixture','fixture',${JSON.stringify({ outcome: "candidate", candidate })})`;
          return candidate;
        });
        const first = yield* create("one", 1);
        let requestId = "one";
        let seq = 0;
        const send = (input: Action, key?: string) =>
          service.write(owner, {
            ...input,
            requestId,
            routeVersion: 1,
            commandId: CommandId.make(key ?? "g-" + ++seq),
          });
        const deny = (input: Action) =>
          send(input).pipe(
            Effect.flip,
            Effect.map((e) => e.message),
          );
        const wrong = { ...owner, sessionId: AuthSessionId.make("stranger") };
        expect(
          (yield* service.read(wrong, { requestId, routeVersion: 1 }).pipe(Effect.flip)).reason,
        ).toBe("owner-required");
        const events: string[] = [];
        expect(
          yield* deny({
            action: "revise-document",
            stage: "design",
            body: "Too soon",
            expectedRevision: 0,
          }),
        ).toMatch(/requirement/);
        for (const stage of ["requirement", "design"] as const) {
          let result = yield* send({
            action: "revise-document",
            stage,
            body: "Draft " + stage,
            expectedRevision: 0,
          });
          let doc = result.documents.find((d) => d.stage === stage)!;
          let ref = { stage, revision: doc.revision, bodyHash: doc.bodyHash };
          yield* send({ action: "raise-question", ...ref, question: "What scope?" });
          result = yield* send({ action: "raise-question", ...ref, question: "WHAT   scope?" });
          const questions = result.questions.filter((q) => q.stage === stage);
          expect(questions).toHaveLength(1);
          expect(
            yield* deny({ action: "decide-document", ...ref, decision: "approve", note: "" }),
          ).toMatch(/open question/);
          yield* send({
            action: "answer-question",
            ...ref,
            questionId: questions[0]!.id,
            answer: "Single page",
          });
          yield* send({
            action: "decide-document",
            ...ref,
            decision: "return",
            note: "Specify page",
          });
          result = yield* send({
            action: "revise-document",
            stage,
            body: "Confirmed " + stage,
            expectedRevision: 1,
          });
          doc = result.documents.find((d) => d.stage === stage)!;
          expect(
            yield* deny({ action: "decide-document", ...ref, decision: "approve", note: "" }),
          ).toMatch(/changed/);
          ref = { stage, revision: doc.revision, bodyHash: doc.bodyHash };
          result = yield* send({
            action: "decide-document",
            ...ref,
            decision: "approve",
            note: "Approved scope",
          });
          expect(result.documents.filter((d) => d.stage === stage).map((d) => d.decision)).toEqual([
            "approve",
            "return",
          ]);
          events.push(stage + " v2 approved after v1 returned");
        }
        expect(yield* approvedFullBrief(db, requestId, 1)).toContain("Confirmed design");

        const criterion = {
          entry: "/index.html",
          selector: "#go",
          before: "Run",
          after: "Done",
          disableAfter: true,
          width: 640,
          height: 400,
        };
        const observe = (id: string) =>
          validation.run(owner, {
            requestId,
            routeVersion: 1,
            candidateSha: first.sha,
            commandId: CommandId.make(id),
            criterion,
          });
        const trial = yield* observe("trial");
        expect(trial.status).toBe("recorded");
        yield* observe("repeat");
        const base = { scope: "project", requiredCommit: baseSha } as const;
        const publish = Effect.fnUntraced(function* (id: string) {
          const state = yield* service.read(owner, { requestId, routeVersion: 1 });
          const row = state.proposals.find((p) => p.id === id)!;
          return yield* send({
            action: "decide-asset",
            proposalId: id,
            contentHash: row.contentHash,
            decision: "approve",
            note: "Reviewed",
          });
        });
        const knowledge = {
          kind: "knowledge",
          body: "Rules v1",
          source: "Requirement v2",
        } as const;
        yield* send(
          { action: "propose-asset", ...base, key: "rules", baseVersion: 0, content: knowledge },
          "rules-1",
        );
        yield* publish("rules-1");
        const testcase = {
          kind: "case",
          body: "Click Run and stay on the same page",
          source: "Requirement v2",
          criterion,
          trialReceiptId: trial.id,
        } as const;
        yield* send(
          { action: "propose-asset", ...base, key: "click", baseVersion: 0, content: testcase },
          "case-1",
        );
        yield* publish("case-1");
        for (const k of ["left", "right"])
          yield* send(
            {
              action: "propose-asset",
              ...base,
              key: "rules",
              baseVersion: 1,
              content: { ...knowledge, body: k },
            },
            k,
          );
        yield* send(
          {
            action: "propose-asset",
            ...base,
            requiredCommit: first.sha,
            key: "dependency",
            baseVersion: 0,
            content: knowledge,
          },
          "dependency-1",
        );
        yield* publish("dependency-1");
        const second = yield* create("two", 2);
        requestId = "two";
        const state = yield* publish("left");
        const assessment = state.applicability.find((a) => a.proposalId === "dependency-1");
        expect(state.checkedCandidateSha).toBe(second.sha);
        expect(assessment).toEqual({
          proposalId: "dependency-1",
          requiredCommit: first.sha,
          status: "missing-commit",
        });
        expect(state.uses).toHaveLength(0);
        expect(
          yield* deny({
            action: "decide-asset",
            decision: "approve",
            proposalId: "right",
            contentHash: state.proposals.find((p) => p.id === "right")!.contentHash,
            note: "",
          }),
        ).toMatch(/concurrent/);
        const restored = yield* send({
          action: "restore-asset",
          ...base,
          key: "rules",
          version: 1,
          expectedVersion: 2,
          note: "Restore earlier rule",
        });
        expect(restored.proposals.find((p) => p.version === 3)?.content).toEqual(knowledge);
        const use = {
          scope: "project",
          generation: 1,
          version: 1,
          candidateSha: second.sha,
        } as const;
        expect(
          yield* deny({
            action: "record-use",
            ...use,
            key: "rules",
            receiptId: null,
            citation: "bad.md",
          }),
        ).toMatch(/cite/);
        const prerequisite = yield* deny({
          action: "record-use",
          ...use,
          key: "dependency",
          receiptId: null,
          citation: "acceptance.md",
        });
        expect(prerequisite).toContain("prerequisite commit " + first.sha);
        yield* send({
          action: "record-use",
          ...use,
          key: "rules",
          receiptId: null,
          citation: "acceptance.md",
        });
        const executed = yield* send({ action: "run-case", ...use, key: "click" }, "execution");
        expect(executed.uses.find((r) => r.key === "click")?.executionStatus).toBe("recorded");
        yield* send({ action: "run-case", ...use, key: "click" }, "execution-repeat");
        expect(yield* selectedGovernanceCases(db, requestId, 1, second.sha)).toEqual([
          { scope: "project", key: "click", version: 1, criterion, invalidatedByQuarantine: false },
        ]);
        yield* send({
          action: "quarantine-case",
          ...base,
          key: "click",
          expectedVersion: 1,
          note: "Verify reset",
        });
        expect(yield* deny({ action: "run-case", ...use, key: "click" })).toMatch(/quarantined/);
        expect(
          (yield* selectedGovernanceCases(db, requestId, 1, second.sha))[0]
            ?.invalidatedByQuarantine,
        ).toBe(true);
        const policy = {
          kind: "policy",
          rounds: 3,
          body: "Three rounds",
          source: "Incident 9",
        } as const;
        yield* send(
          {
            action: "propose-asset",
            scope: "project",
            key: "gate",
            requiredCommit: null,
            baseVersion: 0,
            content: policy,
          },
          "policy",
        );
        yield* send({
          action: "compare-policy",
          proposalId: "policy",
          samples: [
            { receiptId: "repeat", expectedReady: false, rationale: "Third round required" },
            {
              receiptId: "execution-repeat",
              expectedReady: true,
              rationale: "Confirmed known-good case",
            },
          ],
        });
        const report = yield* publish("policy");
        expect(report.comparisons.find((r) => r.receiptId === "repeat")).toMatchObject({
          oldReady: true,
          newReady: false,
          streak: 2,
        });
        expect(report.comparisons.find((r) => r.receiptId === "execution-repeat")).toMatchObject({
          oldReady: true,
          newReady: false,
          expectedReady: true,
          streak: 2,
        });
        expect(yield* minimumGovernanceRounds(db, requestId, 1)).toBe(2);
        const refreshed = yield* send({
          action: "refresh-snapshot",
          expectedGeneration: 1,
          note: "Confirm restored knowledge, quarantine and new gate",
        });
        expect(yield* minimumGovernanceRounds(db, requestId, 1)).toBe(3);
        expect(refreshed.confirmations).toEqual([
          { generation: 1, owner: owner.sessionId, note: "Initial baseline" },
          {
            generation: 2,
            owner: owner.sessionId,
            note: "Confirm restored knowledge, quarantine and new gate",
          },
        ]);
        expect(refreshed.snapshot.filter((r) => r.key === "rules").map((r) => r.version)).toEqual([
          1, 3,
        ]);

        yield* send(
          {
            action: "propose-asset",
            ...base,
            key: "rules",
            baseVersion: 3,
            content: { ...knowledge, body: "left + right" },
          },
          "resolved-rules",
        );
        const resolved = yield* publish("resolved-rules");
        expect(resolved.proposals.find((p) => p.id === "resolved-rules")).toMatchObject({
          baseVersion: 3,
          version: 4,
        });
        yield* send(
          {
            action: "propose-asset",
            scope: "project",
            key: "gate",
            baseVersion: 1,
            requiredCommit: null,
            content: { ...policy, rounds: 2 },
          },
          "policy-2",
        );
        yield* send({
          action: "compare-policy",
          proposalId: "policy-2",
          samples: [
            { receiptId: "repeat", expectedReady: false, rationale: "Third round required" },
            {
              receiptId: "execution-repeat",
              expectedReady: true,
              rationale: "Confirmed known-good case",
            },
          ],
        });
        yield* publish("policy-2");
        const rollback = yield* send({
          action: "restore-asset",
          scope: "project",
          key: "gate",
          expectedVersion: 2,
          version: 1,
          note: "Reviewed regression in labelled scenarios",
        });
        const restoredPolicy = rollback.proposals.find((p) => p.key === "gate" && p.version === 3);
        expect(restoredPolicy?.content).toEqual(policy);
        let regression = null;
        if ((yield* HostProcess.Platform) === "darwin") {
          const digest = yield* Digest.Digest;
          const hash = (body: string) =>
            digest
              .digest(Digest.sha256, new TextEncoder().encode(body))
              .pipe(Effect.map(Hex.encode));
          const profileDir = path.join(
            (yield* Config.ServerConfig).stateDir,
            "codeagent",
            "validation-profiles",
          );
          yield* fs.makeDirectory(profileDir, { recursive: true });
          const profile = yield* encodeProfile({
            repositoryId: "ui",
            repositoryVersion: 1,
            build: { file: "build.mjs", sha256: yield* hash(fixtureBuild) },
            test: { file: "test.mjs", sha256: yield* hash(fixtureTest) },
            probe: { path: "/counter", status: 200, bodySha256: yield* hash("0") },
          });
          const executableCriterion = {
            kind: "application",
            profileSha256: yield* hash(profile),
          } as const;
          yield* fs.writeFileString(
            path.join(profileDir, executableCriterion.profileSha256 + ".json"),
            profile,
          );
          const trial = yield* validation.run(owner, {
            requestId,
            routeVersion: 1,
            candidateSha: second.sha,
            commandId: CommandId.make("new-script-trial"),
            criterion: executableCriterion,
          });
          expect(trial, JSON.stringify(trial)).toMatchObject({
            status: "recorded",
            script: { testExit: 0 },
          });
          yield* send(
            {
              action: "propose-asset",
              ...base,
              key: "click",
              baseVersion: 2,
              content: {
                kind: "case",
                body: "Check the live counter",
                source: "Regression repair",
                criterion: executableCriterion,
                trialReceiptId: trial.id,
              },
            },
            "repaired-case",
          );
          const repair = yield* publish("repaired-case");
          expect(repair.snapshot.find((r) => r.key === "click" && r.generation === 2)?.status).toBe(
            "quarantined",
          );
          const baseline = yield* send({
            action: "refresh-snapshot",
            expectedGeneration: 2,
            note: "Approve repaired script and merged knowledge",
          });
          expect(
            baseline.snapshot.find((r) => r.key === "click" && r.generation === 3),
          ).toMatchObject({ status: "active", version: 3 });
          const reexecuted = yield* send(
            { action: "run-case", ...use, key: "click", generation: 3, version: 3 },
            "approved-script",
          );
          expect(
            reexecuted.uses.find((r) => r.receiptId === "approved-script")?.executionStatus,
          ).toBe("recorded");
          const receipts = yield* validation.list(owner, requestId);
          const actual = receipts.find((r) => r.id === "approved-script");
          expect(actual?.script).toMatchObject({
            testExit: 0,
            buildExit: 0,
            responseStatus: 200,
            profileSha256: executableCriterion.profileSha256,
          });
          regression = {
            caseVersion: 3,
            trialId: trial.id,
            receipt: actual,
            priorGeneration: 2,
            currentGeneration: 3,
          };
        }
        return {
          events,
          regression,
          restoredPolicy,
          mergedVersion: resolved.proposals.find((p) => p.id === "resolved-rules"),
          assessment,
          missingPrerequisite: prerequisite,
          confirmations: refreshed.confirmations,
          pinnedVersions: refreshed.snapshot,
          first: first.sha,
          second: second.sha,
          trial: trial.id,
          uses: refreshed.uses,
          comparisons: report.comparisons,
        };
      }).pipe(Effect.provide(live));
      yield* Effect.promise(() => annotate(JSON.stringify(evidence)));
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);
