import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthSessionId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import type * as NetAddress from "effect/net/NetAddress";
import * as Database from "./Database.ts";
import * as Deployment from "./Deployment.ts";
import * as Review from "./Review.ts";
import * as Vcs from "../vcs/VcsProcess.ts";

it.live(
  "observes each deployed service over HTTP, preserves healthy service results and detects deployment changes within and between rounds",
  () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      let generation = "v1";
      let wrong = false;
      const reply = (service: string) =>
        Effect.sync(() =>
          HttpServerResponse.jsonUnsafe({
            sha: service === "/ui" ? "a".repeat(40) : (wrong ? "c" : "b").repeat(40),
            build: "f".repeat(64),
            deploymentId: service,
            generation: service === "/ui" ? "web-1" : generation,
          }),
        );
      const routes = Layer.mergeAll(
        HttpRouter.add("GET", "/ui", reply("/ui")),
        HttpRouter.add("GET", "/api", reply("/api")),
        HttpRouter.add("GET", "/redirect", HttpServerResponse.redirect("/ui")),
      );
      yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
      const address = (yield* HttpServer.HttpServer).address as NetAddress.InetAddress;
      const endpoint =
        "http://" + (address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1") + ":" + address.port;
      const layer = Deployment.layer.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provideMerge(Layer.merge(Review.layer, Vcs.layer)),
        Layer.provideMerge(Database.layerAt(dir)),
      );
      yield* Effect.gen(function* () {
        const service = yield* Deployment.Deployment;
        const review = yield* Review.Review;
        const db = yield* Database.Database;
        const owner = {
          subject: "one-time-token",
          method: "browser-session-cookie",
          scopes: [AuthOrchestrationOperateScope],
          sessionId: AuthSessionId.make("owner"),
        } as const;
        yield* review.claim(owner, (yield* review.bootstrap()).code);
        yield* db`INSERT INTO development_project VALUES('project','Example')`;
        for (const [index, id] of ["ui", "api"].entries()) {
          yield* db`INSERT INTO development_repository VALUES(${id},'project',1,${id},${dir},'main')`;
          yield* db`INSERT INTO development_request VALUES(${id},'project',${id},1)`;
          yield* db`INSERT INTO development_route VALUES(${id},1,${index ? "simple" : "full"},${id},'',1,${owner.subject},${owner.sessionId})`;
          const result = JSON.stringify({
            outcome: "candidate",
            candidate: {
              repositoryId: id,
              repositoryVersion: 1,
              worktree: dir,
              baseBranch: "main",
              baseSha: "1".repeat(40),
              branch: "codeagent/" + id,
              sha: (index ? "b" : "a").repeat(40),
              summary: id,
              checks: [],
            },
          });
          yield* db`INSERT INTO development_attempt(id,request_id,kind,route_version,profile_id,instance_id,model,policy_id,result)
          VALUES(${id},${id},'author',1,'author','native','model','author',${result})`;
        }
        const query = { requestId: "ui", routeVersion: 1 };
        const services = ["ui", "api"].map((name) => ({
          name,
          candidateRequestId: name,
          candidateRouteVersion: 1,
          versionUrl: endpoint + "/" + name,
        }));
        assert.equal(
          (yield* service
            .write(owner, { ...query, expectedRevision: 0, services })
            .pipe(Effect.flip)).reason,
          "stale-revision",
        );
        for (const stage of ["requirement", "design"]) {
          yield* db`INSERT INTO governance_document VALUES('ui',1,${stage},1,${stage === "design" ? 1 : null},'brief','hash','approve','',${owner.subject})`;
        }
        const blind = [services[0]!, { ...services[1]!, versionUrl: null }];
        yield* service.write(owner, { ...query, expectedRevision: 0, services: blind });
        yield* service.begin("ui", 1, "missing");
        yield* service.finish("ui", 1, "missing");
        assert.deepEqual((yield* service.closedRound("ui", 1, "missing")).blockers, [
          "api:awaiting-deployment",
        ]);
        assert.equal((yield* service.read(owner, query)).round?.end?.[0]?.problem, null);
        yield* service.write(owner, { ...query, expectedRevision: 1, services });
        assert.equal((yield* service.current("ui", 1))?.candidates.length, 2);
        yield* service.begin("ui", 1, "mixed");
        wrong = true;
        yield* service.finish("ui", 1, "mixed");
        wrong = false;
        assert.deepEqual((yield* service.closedRound("ui", 1, "mixed")).blockers, [
          "api:wrong-runtime-version",
        ]);
        yield* service.begin("ui", 1, "drift");
        generation = "v2";
        yield* service.finish("ui", 1, "drift");
        assert.deepEqual((yield* service.closedRound("ui", 1, "drift")).blockers, [
          "api:deployment-changed-during-round",
        ]);
        yield* service.begin("ui", 1, "stable");
        yield* service.finish("ui", 1, "stable");
        const first = yield* service.closedRound("ui", 1, "stable");
        generation = "v3";
        yield* service.begin("ui", 1, "redeploy");
        yield* service.finish("ui", 1, "redeploy");
        const second = yield* service.closedRound("ui", 1, "redeploy");
        assert.equal(first.valid, true);
        assert.equal(second.valid, true);
        assert.notEqual(first.versionFingerprint, second.versionFingerprint);
        const redirected = [services[0]!, { ...services[1]!, versionUrl: endpoint + "/redirect" }];
        yield* service.write(owner, { ...query, expectedRevision: 2, services: redirected });
        yield* service.begin("ui", 1, "redirect");
        yield* service.finish("ui", 1, "redirect");
        assert.deepEqual((yield* service.closedRound("ui", 1, "redirect")).blockers, [
          "api:unreadable-version",
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          FetchHttpClient.layer,
          NodeHttpServer.layerTest,
        ),
      ),
    ),
);
