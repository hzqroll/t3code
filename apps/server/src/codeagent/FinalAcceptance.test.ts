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
        yield* final.write(owner, decision(second.reportHash!));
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
