import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CommandId,
  type CodeAgentAcceptancePlan,
} from "@t3tools/contracts";
import * as EffectConfig from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { chromium } from "playwright-core";
import { expect } from "vite-plus/test";
import * as Config from "../config.ts";
import * as Preview from "../preview/PreviewBrowser.ts";
import * as Vcs from "../vcs/VcsProcess.ts";
import * as Database from "./Database.ts";
import * as Git from "./DevelopmentGit.ts";
import * as Review from "./Review.ts";
import { getCaptureDraft, writeCaptureDraft } from "./KnowledgeCapture.ts";
import * as Deployment from "./Deployment.ts";
import * as Final from "./FinalAcceptance.ts";
import { validation } from "./layers.ts";

it.live(
  "requires complete fresh rounds, current readable evidence and a paired owner's decision",
  ({ annotate }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem,
        path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = path.join(dir, "repo");
      yield* fs.makeDirectory(source);
      const chrome = yield* EffectConfig.String("T3_CODEAGENT_TEST_CHROME").pipe(
        EffectConfig.withDefault(chromium.executablePath()),
      );
      const services = Final.layer.pipe(
        Layer.provide(Layer.merge(validation, Deployment.layer)),
        Layer.provideMerge(Layer.merge(Review.layer, Git.layer)),
        Layer.provideMerge(Database.layer),
        Layer.provideMerge(Config.layerTest(source, dir)),
        Layer.provideMerge(Vcs.layer),
        Layer.provide(
          Layer.succeed(Preview.PreviewBrowser, {
            executable: Effect.succeed(chrome),
            installed: Effect.succeedSome(chrome),
          }),
        ),
      );
      const results = yield* Effect.gen(function* () {
        const owner = {
          subject: "one-time-token",
          method: "browser-session-cookie",
          sessionId: AuthSessionId.make("acceptance-owner"),
          scopes: [AuthOrchestrationOperateScope],
        } as const;
        const review = yield* Review.Review;
        yield* review.claim(owner, (yield* review.bootstrap()).code);
        const git = yield* Git.DevelopmentGit,
          process = yield* Vcs.VcsProcess,
          db = yield* Database.Database,
          final = yield* Final.FinalAcceptance;
        const runGit = (...args: string[]) =>
          process.run({ operation: "test.init", command: "git", cwd: source, args });
        yield* runGit("init", "-b", "main");
        yield* fs.writeFileString(
          path.join(source, "index.html"),
          "<!doctype html><button id='ok'>Go</button>",
        );
        yield* runGit("add", "index.html");
        yield* runGit(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "commit",
          "-m",
          "Initial",
        );
        const { baseSha } = yield* git.inspect(source, "main");
        const id = "000000000000000000000000000000fe",
          requestId = "request";
        const sample = { id: "repo", version: 1, folder: source, baseSha, baseBranch: "main" };
        const tree = yield* git.prepare(id, sample);
        yield* fs.writeFileString(
          path.join(tree, "index.html"),
          "<!doctype html><button id='ok' onclick=\"this.textContent='Done';this.disabled=true\">Go</button>",
        );
        const candidate = {
          repositoryId: "repo",
          repositoryVersion: 1,
          baseBranch: "main",
          baseSha,
          ...(yield* git.commit(id, sample)),
          summary: "Confirm",
          checks: [],
        };
        yield* db`INSERT INTO development_project VALUES('project','Fixture')`;
        yield* db`INSERT INTO development_repository VALUES('repo','project',1,'UI',${source},'main')`;
        yield* db`INSERT INTO development_request VALUES(${requestId},'project','Confirm',1)`;
        yield* db`INSERT INTO development_route VALUES(${requestId},1,'simple','repo','',1,${owner.subject},${owner.sessionId})`;
        yield* db`INSERT INTO development_attempt(id,request_id,kind,route_version,profile_id,instance_id,model,policy_id,result)
        VALUES(${id},${requestId},'author',1,'p','i','m','policy',${JSON.stringify({ outcome: "candidate", candidate })})`;
        const criterion = {
          entry: "/index.html",
          selector: "#ok",
          before: "Go",
          after: "Done",
          disableAfter: true,
          width: 800,
          height: 600,
        };
        const plan: typeof CodeAgentAcceptancePlan.Type = {
          routeVersion: 1,
          candidateSha: candidate.sha,
          basis: "Go becomes disabled and reads Done.",
          conditions: [criterion],
          targetRounds: 2,
        };
        const baselineId = CommandId.make("baseline");
        const frozen = yield* final.write(owner, {
          requestId,
          commandId: baselineId,
          action: "freeze",
          expectedBaseline: null,
          plan,
        });
        const round = (name: string) =>
          final.write(owner, {
            requestId,
            commandId: CommandId.make(name),
            action: "run-round",
            baselineId,
          });
        const decision = (reportHash: string) => ({
          requestId,
          action: "decide" as const,
          commandId: CommandId.make("approve"),
          baselineId,
          reportHash,
          decision: "approve" as const,
          note: "Reviewed both rounds.",
        });
        const first = yield* round("first");
        expect(first.validRounds).toBe(1);
        expect((yield* round("first")).validRounds).toBe(1);
        expect(
          (yield* final.write(owner, decision(first.reportHash!)).pipe(Effect.flip)).reason,
        ).toBe("stale-revision");
        const second = yield* round("second");
        expect(second.blockers).toEqual([]);
        const ordinary = { ...owner, sessionId: AuthSessionId.make("unpaired") };
        expect(
          (yield* final.write(ordinary, decision(second.reportHash!)).pipe(Effect.flip)).reason,
        ).toBe("owner-required");
        expect(second.captureDrafts).toEqual([]);
        const marker = {
          roundId: "second",
          receiptId: second.rounds[1]!.receiptIds[0]!,
          condition: "The confirmation button has been clicked",
          expectedAction: "Disable it after successful submission",
        };
        const markedDecision = { ...decision(second.reportHash!), reusableConclusion: marker };
        const capturedReport = yield* final.write(owner, markedDecision);
        expect(capturedReport.captureDrafts).toHaveLength(1);
        expect((yield* final.write(owner, markedDecision)).captureDrafts).toEqual(
          capturedReport.captureDrafts,
        );
        expect(
          (yield* final.write(owner, decision(second.reportHash!)).pipe(Effect.flip)).reason,
        ).toBe("command-conflict");
        const draft = yield* getCaptureDraft(
          db,
          "project",
          capturedReport.captureDrafts![0]!.draftId,
        );
        expect(draft.source.actual).toContain("Done");
        expect(draft.previewBody).toContain("Disable it after successful submission");
        const approved = yield* final.approved(owner, requestId);
        expect(approved.receiptIds).toHaveLength(2);
        expect(new Set(approved.receiptIds).size).toBe(2);
        const receiptId = approved.receiptIds[0]!;
        const [original] = yield* db<{
          receipt_json: string;
        }>`SELECT receipt_json FROM development_check WHERE command_id=${receiptId}`;
        yield* db`UPDATE development_check SET receipt_json=NULL WHERE command_id=${receiptId}`;
        const missing = yield* final.read(owner, { requestId });
        expect(missing.rounds[0]?.blockers).toContain("missing-execution:0");
        yield* db`UPDATE development_check SET receipt_json='{' WHERE command_id=${receiptId}`;
        const malformed = yield* final.read(owner, { requestId });
        expect(malformed.rounds[0]?.blockers).toContain("unreadable-evidence:0");
        yield* db`UPDATE development_check SET receipt_json=${original!.receipt_json} WHERE command_id=${receiptId}`;
        yield* db`UPDATE development_check SET png=NULL WHERE command_id=${approved.receiptIds[0]!}`;
        const damaged = yield* final.read(owner, { requestId });
        expect(damaged.rounds[0]?.blockers).toContain("unreadable-evidence:0");
        expect((yield* final.approved(owner, requestId).pipe(Effect.flip)).reason).toBe(
          "stale-revision",
        );
        const next = yield* final.write(owner, {
          requestId,
          commandId: CommandId.make("wrong-plan"),
          action: "freeze",
          expectedBaseline: baselineId,
          plan: { ...plan, conditions: [{ ...criterion, after: "Incorrect" }] },
        });
        expect(next.validRounds).toBe(0);
        const failed = yield* final.write(owner, {
          requestId,
          baselineId: next.baselineId!,
          commandId: CommandId.make("wrong-condition"),
          action: "run-round",
        });
        expect(failed.blockers).toContain("open-defect:0");
        expect(failed.captureDrafts).toEqual([]);
        const capture = {
          action: "capture-receipt" as const,
          requestId,
          baselineId: next.baselineId!,
          reportHash: failed.reportHash!,
          commandId: CommandId.make("capture-failed"),
          finding: {
            roundId: "wrong-condition",
            receiptId: failed.rounds[0]!.receiptIds[0]!,
            condition: "The expected button label was changed",
          },
        };
        const wrongReceipt = {
          ...capture,
          finding: { ...capture.finding, receiptId: approved.receiptIds[0]! },
        };
        expect((yield* final.write(owner, wrongReceipt).pipe(Effect.flip)).reason).toBe(
          "stale-revision",
        );
        expect(
          (yield* final
            .write(owner, { ...capture, reportHash: second.reportHash! })
            .pipe(Effect.flip)).reason,
        ).toBe("stale-revision");
        expect((yield* final.write(ordinary, capture).pipe(Effect.flip)).reason).toBe(
          "owner-required",
        );
        for (const finding of [
          { ...capture.finding, condition: "。。。" },
          { ...capture.finding, expectedAction: "！！！" },
        ]) {
          expect(
            (yield* final.write(owner, { ...capture, finding }).pipe(Effect.flip)).message,
          ).toMatch(/letter, number, or symbol/);
        }
        const archived = yield* final.write(owner, capture);
        expect(archived.blockers).toEqual(failed.blockers);
        const again = yield* final.write(owner, {
          ...capture,
          commandId: CommandId.make("capture-again"),
        });
        expect(again.captureDrafts).toEqual(archived.captureDrafts);
        const incomplete = yield* getCaptureDraft(
          db,
          "project",
          archived.captureDrafts![0]!.draftId,
        );
        expect(incomplete.status).toBe("incomplete");
        expect(incomplete.source.actual).toContain("diagnostic");
        expect(incomplete.previewBody).toBe("");
        const supplement = (id: string, expectedAction: string) => ({
          ...capture,
          commandId: CommandId.make(id),
          finding: { ...capture.finding, expectedAction },
        });
        const supplemented = yield* final.write(
          owner,
          supplement("supply-action", "Examine the release receipt"),
        );
        expect(supplemented.captureDrafts).toEqual(archived.captureDrafts);
        const updated = yield* getCaptureDraft(db, "project", incomplete.id);
        expect(updated.content.expectedAction).toBe("Examine the release receipt");
        expect(updated.revision).toBe(incomplete.revision + 1);
        yield* final.write(owner, supplement("same-action", "Examine the release receipt"));
        expect((yield* getCaptureDraft(db, "project", incomplete.id)).revision).toBe(
          updated.revision,
        );
        const conflict = yield* final
          .write(owner, supplement("other-action", "Accept automatically"))
          .pipe(Effect.flip);
        expect(conflict.message).toMatch(/existing draft/i);
        const edited = yield* writeCaptureDraft(db, "project", owner.sessionId, {
          action: "edit",
          commandId: CommandId.make("correct-acceptance"),
          projectId: "project",
          draftId: updated.id,
          expectedRevision: updated.revision,
          content: { ...updated.content, title: "Owner corrected title", expectedAction: "" },
        });
        expect(
          (yield* final
            .write(owner, supplement("propose-new", "Verify manually"))
            .pipe(Effect.flip)).message,
        ).toMatch(/existing draft/i);
        const ignored = yield* writeCaptureDraft(db, "project", owner.sessionId, {
          action: "ignore",
          commandId: CommandId.make("ignore-finding"),
          projectId: "project",
          draftId: edited.id,
          expectedRevision: edited.revision,
        });
        expect(
          (yield* final
            .write(owner, supplement("after-ignore", "Verify manually"))
            .pipe(Effect.flip)).message,
        ).toMatch(/existing draft/i);
        expect(yield* getCaptureDraft(db, "project", ignored.id)).toEqual(ignored);
        const restored = yield* writeCaptureDraft(db, "project", owner.sessionId, {
          action: "restore",
          commandId: CommandId.make("restore-finding"),
          projectId: "project",
          draftId: ignored.id,
          expectedRevision: ignored.revision,
        });
        const ready = yield* writeCaptureDraft(db, "project", owner.sessionId, {
          action: "edit",
          commandId: CommandId.make("confirm-finding"),
          projectId: "project",
          draftId: restored.id,
          expectedRevision: restored.revision,
          content: {
            ...restored.content,
            expectedAction: "Review in person",
            decisionUse: "Confirm button label",
          },
        });
        const published = yield* writeCaptureDraft(db, "project", owner.sessionId, {
          action: "approve",
          commandId: CommandId.make("publish-finding"),
          projectId: "project",
          draftId: ready.id,
          expectedRevision: ready.revision,
          reviewedHash: ready.reviewedHash,
          confirm: true,
        });
        expect(
          (yield* final
            .write(owner, supplement("after-publish", "Ignore the label"))
            .pipe(Effect.flip)).message,
        ).toMatch(/existing draft/i);
        expect((yield* getCaptureDraft(db, "project", published.id)).release).toEqual(
          published.release,
        );
        const historic = yield* final.read(owner, { requestId, baselineId });
        expect(historic.earlierBaselines).toContain(baselineId);
        expect(historic.captureDrafts).toEqual(capturedReport.captureDrafts);
        const concurrent = yield* Effect.forEach(
          ["补齐编号", "退回"],
          (expectedAction, i) =>
            final
              .write(owner, {
                ...capture,
                commandId: CommandId.make("concurrent-" + i),
                finding: { ...capture.finding, condition: "0", expectedAction },
              })
              .pipe(Effect.result),
          { concurrency: 2 },
        );
        expect(concurrent.filter((result) => result._tag === "Success")).toHaveLength(1);
        expect(concurrent.filter((result) => result._tag === "Failure")).toHaveLength(1);
        const beforeSwitch = {
          ...capture,
          commandId: CommandId.make("before-switch"),
          finding: { ...capture.finding, condition: "Alternate input" },
        };
        yield* final.write(owner, beforeSwitch);
        yield* db`INSERT INTO knowledge_vault_project(project_id,imported_project) VALUES('project','other-library')
          ON CONFLICT(project_id) DO UPDATE SET imported_project=excluded.imported_project`;
        const staleTarget = yield* final
          .write(owner, {
            ...beforeSwitch,
            commandId: CommandId.make("after-switch"),
            finding: { ...beforeSwitch.finding, expectedAction: "Review manually" },
          })
          .pipe(Effect.flip);
        expect(staleTarget.message).toMatch(/project or target version changed/i);
        return {
          candidate: candidate.sha,
          baseline: frozen.baselineId,
          first: first.validRounds,
          second: second.validRounds,
          approved,
          missing: missing.rounds[0]?.blockers,
          malformed: malformed.rounds[0]?.blockers,
          damaged: damaged.rounds[0]?.blockers,
          failed: failed.blockers,
        };
      }).pipe(Effect.provide(services));
      yield* Effect.promise(() => annotate(JSON.stringify(results)));
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
);
