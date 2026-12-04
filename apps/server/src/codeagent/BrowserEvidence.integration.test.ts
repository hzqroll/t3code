// @effect-diagnostics nodeBuiltinImport:off - This fixture serves a real local page to the host's Chromium.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationSnapshot,
  type PreviewAutomationStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { chromium } from "playwright-core";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect } from "vite-plus/test";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as Channel from "../preview/DesktopBrowserChannel.ts";
import * as Manager from "../preview/Manager.ts";
import * as Activity from "../preview/PreviewAgentActivity.ts";
import * as Browser from "../preview/PreviewBrowser.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as Database from "./Database.ts";
import * as Evidence from "./Evidence.ts";
import * as Review from "./Review.ts";
import * as Roles from "./RoleProfiles.ts";
import * as Stages from "./StageDispatch.ts";

const fixtureServer = Effect.acquireRelease(
  Effect.callback<NodeHttp.Server, Error>((resume) => {
    const server = NodeHttp.createServer((request, response) => {
      if (request.url !== "/review") {
        response.writeHead(404).end();
        return;
      }
      response
        .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        .end(
          `<!doctype html><html lang="en"><title>Review fixture</title><h1>Review fixture</h1><button onclick="this.textContent='Confirmed'">Confirm</button></html>`,
        );
    });

    server.once("error", (error) => resume(Effect.fail(error)));
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
  }),
  (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
);

it.live(
  "records a real host browser click and returns the same screenshot to both paired sessions",
  ({ annotate }) =>
    Effect.gen(function* () {
      const server = yield* fixtureServer;
      const url = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/review`;
      const environmentId = EnvironmentId.make("review-browser-integration");
      const threadId = ThreadId.make("workflow:codeagent:browser-integration");
      const role = {
        id: "reviewer",
        role: "reviewer" as const,
        model: "test",
        executable: "/test",
        instanceId: "reviewer",
        testUrl: url,
      };
      const evidence = Evidence.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Stages.layer,
            Review.layer,
            Layer.mock(Roles.RoleProfiles)({ list: () => Effect.succeed([role]) }),
          ),
        ),
        Layer.provideMerge(Database.layer),
      );
      const executable =
        (yield* HostProcess.Environment).T3_CODEAGENT_TEST_CHROME ?? chromium.executablePath();
      const services = ServerBrowser.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Broker.layer.pipe(Layer.provideMerge(evidence)),
            Manager.layer,
            Activity.layer,
            Channel.layer,
            Layer.succeed(Environment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(environmentId),
              getDescriptor: Effect.die("unused descriptor"),
            }),
            Layer.succeed(Browser.PreviewBrowser, {
              executable: Effect.succeed(executable),
              installed: Effect.succeedSome(executable),
            }),
          ),
        ),
        Layer.provideMerge(
          Config.layerTest(yield* HostProcess.WorkingDirectory, {
            prefix: "codeagent-real-browser-",
          }),
        ),
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      );
      const { image, receipt } = yield* Effect.gen(function* () {
        yield* ServerBrowser.ServerBrowser;
        const sql = yield* Database.Database,
          review = yield* Review.Review,
          evidence = yield* Evidence.Evidence;
        const broker = yield* Broker.PreviewAutomationBroker;
        const web = {
          subject: "one-time-token",
          method: "browser-session-cookie",
          sessionId: AuthSessionId.make("web"),
          scopes: [AuthOrchestrationOperateScope],
        } as const;
        const desktop = {
          ...web,
          subject: "desktop-bootstrap",
          method: "bearer-access-token",
          sessionId: AuthSessionId.make("desktop"),
        } as const;
        yield* review.claim(web, (yield* review.bootstrap()).code);
        yield* review.claim(desktop, (yield* review.invite(web)).code);
        yield* sql`INSERT INTO stage_attempt VALUES('review-test',1,'hash','reviewer',1,'project','reviewer','test','policy','run',${threadId})`;
        const scope = {
          environmentId,
          thread: {
            threadId,
            providerSessionId: "test-driver",
            providerInstanceId: ProviderInstanceId.make("reviewer"),
          },
          client: undefined,
          requestNamespace: "review",
          capabilities: new Set(["preview"] as const),
          issuedAt: 1,
        };
        yield* Effect.yieldNow;
        const prematurely = yield* broker
          .invoke({ scope, operation: "click", input: { selector: "button" } })
          .pipe(Effect.result);
        expect(prematurely._tag).toBe("Failure");
        const opened = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { url, open: false },
          timeoutMs: 30000,
        });
        expect(opened.url).toBe(url);
        const before = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          operation: "snapshot",
          input: {},
        });
        expect(before.visibleText).toContain("Confirm");
        expect(yield* evidence.list).toHaveLength(0);
        yield* broker.invoke({ scope, operation: "click", input: { selector: "button" } });
        const after = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          operation: "snapshot",
          input: { pixelsRequired: false },
        });
        expect(after.visibleText).toContain("Confirmed");
        const receipts = yield* evidence.list;
        expect(receipts).toHaveLength(1);
        const receipt = receipts[0]!;
        const image = yield* evidence.read(web, receipt.attemptId, receipt.receipt);
        expect(image).toEqual(yield* evidence.read(desktop, receipt.attemptId, receipt.receipt));
        expect(image.data).toBe(after.screenshot.data);
        expect(image.data).not.toBe(before.screenshot.data);
        yield* review.unpair(desktop);
        yield* review.unpair(web);
        expect(
          (yield* evidence.read(web, receipt.attemptId, receipt.receipt).pipe(Effect.result))._tag,
        ).toBe("Failure");
        return { image, receipt };
      }).pipe(Effect.provide(services));
      yield* Effect.promise(() =>
        annotate(JSON.stringify({ driver: "host browser integration", ...receipt }), {
          contentType: "image/png",
          body: image.data,
        }),
      );
    }).pipe(Effect.scoped),
);
