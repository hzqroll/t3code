import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import { it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthSessionId, CommandId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { chromium } from "playwright-core";
import { expect } from "vite-plus/test";

import * as Config from "../config.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as Vcs from "../vcs/VcsProcess.ts";
import * as Browser from "./CandidateBrowserCheck.ts";
import * as Validation from "./CandidateValidation.ts";
import * as Database from "./Database.ts";
import * as Git from "./DevelopmentGit.ts";
import * as Review from "./Review.ts";
import * as Site from "./StaticCandidateSite.ts";

import {
  fixtureApplication,
  fixtureBuild,
  fixtureTest,
} from "./CandidateApplicationFixture.test-support.ts";

const fixtureFailure = "console.error('regression failed'); process.exitCode=3;";
const fixtureDrift = `await fetch(process.env.CODEAGENT_URL + '/deploy', {method:'POST'});`;

const encodeFixture = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it.live(
  "accepts the pinned live build and keeps stale, dirty and replayed executions from adding a receipt",
  ({ annotate }) => {
    const executable = process.env.T3_CODEAGENT_TEST_CHROME ?? chromium.executablePath();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = path.join(tmp, "source");
      yield* fs.makeDirectory(source);
      const chrome = Layer.succeed(PreviewBrowser.PreviewBrowser, {
        executable: Effect.succeed(executable),
        installed: Effect.succeedSome(executable),
      });
      let serveOlder: string | undefined;
      const observedSite = Layer.effect(
        Site.StaticCandidateSite,
        Effect.map(Site.StaticCandidateSite, (site) => ({
          start: (id, sha) => site.start(id, serveOlder ?? sha),
        })),
      ).pipe(Layer.provide(Site.layer));
      const services = Validation.layer.pipe(
        Layer.provide(Browser.layer.pipe(Layer.provide(Layer.merge(observedSite, chrome)))),
        Layer.provideMerge(Layer.merge(Review.layer, Git.layer)),
        Layer.provideMerge(Database.layer),
        Layer.provideMerge(Config.layerTest(source, tmp)),
        Layer.provideMerge(Vcs.layer),
      );
      const report = yield* Effect.gen(function* () {
        const db = yield* Database.Database;
        const git = yield* Git.DevelopmentGit;
        const gitProcess = yield* Vcs.VcsProcess;
        const validation = yield* Validation.CandidateValidation;
        const review = yield* Review.Review;
        const owner = {
          subject: "one-time-token",
          method: "browser-session-cookie",
          sessionId: AuthSessionId.make("verification-owner"),
          scopes: [AuthOrchestrationOperateScope],
        } as const;
        yield* review.claim(owner, (yield* review.bootstrap()).code);

        const sourceGit = (...args: string[]) =>
          gitProcess.run({ operation: "test.git", command: "git", cwd: source, args });
        const html =
          '<!doctype html><button id="confirm">Confirm</button><script src="/button.js"></script>';
        yield* sourceGit("init", "-b", "main");
        yield* fs.writeFileString(path.join(source, "index.html"), html);
        yield* fs.writeFileString(
          path.join(source, "button.js"),
          "document.querySelector('button').onclick = () => {};",
        );
        for (const [name, body] of Object.entries({
          "build.mjs": fixtureBuild,
          "app.mjs": fixtureApplication,
          "test.mjs": fixtureTest,
          "drift.mjs": fixtureDrift,
          "failure.mjs": fixtureFailure,
        }))
          yield* fs.writeFileString(path.join(source, name), body);
        yield* sourceGit("add", ".");
        yield* sourceGit(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "commit",
          "-m",
          "Old UI",
        );
        const { baseSha } = yield* git.inspect(source, "main");
        const attemptId = "000000000000000000000000000000a1";
        const requestId = "confirmation";
        const sample = { id: "ui", version: 1, folder: source, baseBranch: "main", baseSha };
        const workspace = yield* git.prepare(attemptId, sample);
        yield* fs.writeFileString(
          path.join(workspace, "button.js"),
          "const button = document.querySelector('button'); button.onclick = () => { button.textContent = 'Confirmed'; button.disabled = true; };",
        );
        const committed = yield* git.commit(attemptId, sample);
        const candidate = {
          repositoryId: "ui",
          repositoryVersion: 1,
          baseBranch: "main",
          baseSha,
          ...committed,
          summary: "Confirmation",
          checks: [],
        };
        yield* db`INSERT INTO development_project VALUES('project','UI')`;
        yield* db`INSERT INTO development_repository VALUES('ui','project',1,'UI',${source},'main')`;
        yield* db`INSERT INTO development_request VALUES(${requestId},'project','Confirm on the same page',1)`;
        yield* db`INSERT INTO development_route VALUES(${requestId},1,'simple','ui','',1,${owner.subject},${owner.sessionId})`;
        const result = yield* encodeFixture({
          outcome: "candidate",
          candidate,
        });
        yield* db`INSERT INTO development_attempt(id,request_id,kind,route_version,profile_id,instance_id,model,policy_id,result)
        VALUES(${attemptId},${requestId},'author',1,'fixture','fixture','fixture','fixture',${result})`;

        const first = {
          commandId: CommandId.make("first"),
          requestId,
          routeVersion: 1,
          candidateSha: committed.sha,
          criterion: {
            entry: "/index.html",
            selector: "#confirm",
            before: "Confirm",
            after: "Confirmed",
            disableAfter: true,
            width: 1280,
            height: 800,
          },
        };
        const count = () =>
          validation
            .list(owner, requestId)
            .pipe(Effect.map((rows) => rows.filter((row) => row.status === "recorded").length));

        expect(
          (yield* validation
            .run({ ...owner, sessionId: AuthSessionId.make("ordinary") }, first)
            .pipe(Effect.flip)).reason,
        ).toBe("owner-required");
        const correct = yield* validation.run(owner, first);
        expect(correct.status).toBe("recorded");
        expect(correct.observedStart).toEqual(correct.observedEnd);
        expect(correct.observedStart?.sha).toBe(candidate.sha);
        expect(correct.before).toEqual({ text: "Confirm", disabled: false });
        expect(correct.after).toEqual({ text: "Confirmed", disabled: true });
        expect(correct.samePage).toBe(true);
        expect((yield* validation.image(owner, correct.id)).sha256).toBe(correct.imageSha);

        const replayed = yield* validation.run(owner, first);
        expect(replayed).toEqual(correct);
        const afterReplay = yield* count();
        expect(afterReplay).toBe(1);
        expect(
          (yield* validation.run(owner, { ...first, routeVersion: 2 }).pipe(Effect.flip)).message,
        ).toContain("different execution");

        serveOlder = baseSha;
        const stale = yield* validation.run(owner, {
          ...first,
          commandId: CommandId.make("stale"),
        });
        serveOlder = undefined;
        expect(stale).toMatchObject({
          status: "diagnostic",
          reason: "wrong-runtime-version",
          observedStart: { sha: baseSha },
          imageSha: null,
        });
        const afterStale = yield* count();
        expect(afterStale).toBe(1);

        yield* fs.writeFileString(path.join(workspace, "unsaved.txt"), "uncommitted input");
        const dirty = yield* validation.run(owner, {
          ...first,
          commandId: CommandId.make("dirty"),
        });
        yield* fs.remove(path.join(workspace, "unsaved.txt"));
        expect(dirty).toMatchObject({
          status: "diagnostic",
          reason: "dirty-worktree",
          observedStart: null,
          imageSha: null,
        });
        const afterDirty = yield* count();
        expect(afterDirty).toBe(1);

        const rerun = yield* validation.run(owner, {
          ...first,
          commandId: CommandId.make("rerun"),
        });
        expect(rerun.status).toBe("recorded");
        expect(rerun.id).not.toBe(correct.id);
        expect(rerun.round).toBeGreaterThan(correct.round);
        expect(rerun.imageSha).toBe(correct.imageSha);
        const afterRerun = yield* count();
        expect(afterRerun).toBe(2);
        const application = yield* Effect.gen(function* () {
          if ((yield* HostProcess.Platform) !== "darwin") return null;
          const digest = yield* Digest.Digest;
          const hash = (value: string) =>
            digest
              .digest(Digest.sha256, new TextEncoder().encode(value))
              .pipe(Effect.map(Hex.encode));
          const profiles = path.join(
            (yield* Config.ServerConfig).stateDir,
            "codeagent",
            "validation-profiles",
          );
          yield* fs.makeDirectory(profiles, { recursive: true });
          const profile = {
            repositoryId: "ui",
            repositoryVersion: 1,
            build: { file: "build.mjs", sha256: yield* hash(fixtureBuild) },
            test: { file: "test.mjs", sha256: yield* hash(fixtureTest) },
            probe: { path: "/counter", status: 200, bodySha256: yield* hash("0") },
          };
          const runApplication = Effect.fnUntraced(function* (id: string, config: typeof profile) {
            const json = JSON.stringify(config);
            const profileSha256 = yield* hash(json);
            yield* fs.writeFileString(path.join(profiles, profileSha256 + ".json"), json);
            return yield* validation.run(owner, {
              ...first,
              commandId: CommandId.make(id),
              criterion: { kind: "application", profileSha256 },
            });
          });
          const valid = yield* runApplication("application", profile);
          expect(valid, JSON.stringify(valid)).toMatchObject({
            status: "recorded",
            imageSha: null,
            reason: null,
            observedStart: { sha: committed.sha },
            observedEnd: { sha: committed.sha },
            script: {
              buildExit: 0,
              testExit: 0,
              responseStatus: 200,
              artifactSha256: yield* hash(fixtureApplication),
            },
          });
          expect(valid.script?.output).toContain("counter advanced to 1");
          expect(yield* runApplication("application", profile)).toEqual(valid);
          const drift = yield* runApplication("drift", {
            ...profile,
            test: { file: "drift.mjs", sha256: yield* hash(fixtureDrift) },
          });
          expect(drift).toMatchObject({
            status: "diagnostic",
            reason: "wrong-runtime-version",
            observedEnd: { sha: "0".repeat(40) },
          });
          const changed = yield* runApplication("modified", {
            ...profile,
            test: { ...profile.test, sha256: "0".repeat(64) },
          });
          expect(changed.reason).toBe("unapproved-profile");
          const failed = yield* runApplication("failed-script", {
            ...profile,
            test: { file: "failure.mjs", sha256: yield* hash(fixtureFailure) },
          });
          expect(failed).toMatchObject({
            status: "diagnostic",
            reason: "script-failed",
            script: { testExit: 3 },
          });
          const incorrectApi = yield* runApplication("wrong-response", {
            ...profile,
            probe: { ...profile.probe, bodySha256: yield* hash("unexpected") },
          });
          expect(incorrectApi).toMatchObject({
            status: "diagnostic",
            reason: "api-assertion-failed",
            script: { testExit: null },
          });
          expect(yield* count()).toBe(3);
          return { valid, drift, changed, failed, incorrectApi, approvedProfile: profile };
        });
        return {
          correct,
          stale,
          dirty,
          replayed,
          rerun,
          application,
          recorded: { afterReplay, afterStale, afterDirty, afterRerun },
        };
      }).pipe(Effect.provide(services));
      yield* Effect.promise(() =>
        annotate(JSON.stringify({ test: "M1-02 candidate verification", ...report })),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    );
  },
);
