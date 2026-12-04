import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthSessionId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Database from "./Database.ts";
import * as Evidence from "./Evidence.ts";
import * as Review from "./Review.ts";
import * as Roles from "./RoleProfiles.ts";
import * as Stages from "./StageDispatch.ts";

it.effect(
  "archives a trusted reviewer click with one verified image, and authorizes each read",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const base = Database.layerAt(dir);
      const url = "http://127.0.0.1:19345/review.html";
      const fixture =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l5sAAAAASUVORK5CYII=";
      yield* Effect.gen(function* () {
        const evidence = yield* Evidence.Evidence,
          sql = yield* Database.Database,
          review = yield* Review.Review;
        const web = {
          subject: "one-time-token",
          method: "browser-session-cookie",
          sessionId: AuthSessionId.make("web"),
          scopes: [AuthOrchestrationOperateScope],
        } as const;
        const electron = {
          ...web,
          subject: "desktop-bootstrap",
          method: "bearer-access-token",
          sessionId: AuthSessionId.make("desktop"),
        } as const;
        yield* review.claim(web, (yield* review.bootstrap()).code);
        yield* review.claim(electron, (yield* review.invite(web)).code);
        yield* sql`INSERT INTO stage_attempt VALUES('A',1,'hash','reviewer',1,'p','r','m','policy','run','workflow:codeagent:r')`;
        const ctx = {
          threadId: "workflow:codeagent:r",
          connectionId: "server-browser",
          tabId: "tab",
          requestId: "open",
        };
        const snapshot = {
          url,
          screenshot: { width: 1, height: 1, mimeType: "image/png", data: fixture },
        };
        yield* evidence.capture(ctx, "open", { url });
        yield* evidence.capture(ctx, "snapshot", snapshot);
        assert.deepEqual(yield* evidence.list, []);
        yield* evidence.capture({ ...ctx, requestId: "click-1" }, "click", {});
        yield* evidence.capture({ ...ctx, requestId: "snapshot-1" }, "snapshot", snapshot);
        yield* evidence.capture({ ...ctx, requestId: "snapshot-2" }, "snapshot", snapshot);
        const list = yield* evidence.list;
        assert.lengthOf(list, 1);
        const receipt = list[0]!.receipt;
        const image = yield* evidence.read(web, "A", receipt);
        assert.equal(image.data, fixture);
        assert.deepEqual(yield* evidence.read(electron, "A", receipt), image);
        assert.equal(
          (yield* evidence
            .read({ ...web, sessionId: AuthSessionId.make("other") }, "A", receipt)
            .pipe(Effect.flip))._tag,
          "CodeAgentRequestError",
        );
        assert.equal(
          (yield* evidence.read(web, "B", receipt).pipe(Effect.flip))._tag,
          "CodeAgentStageError",
        );
        yield* evidence.capture({ ...ctx, requestId: "click-2" }, "click", {});
        assert.equal(
          (yield* evidence
            .capture(ctx, "snapshot", { ...snapshot, url: "http://another.test/" })
            .pipe(Effect.flip))._tag,
          "CodeAgentStageError",
        );
        yield* sql`UPDATE browser_evidence SET png=${new Uint8Array([1])} WHERE receipt=${receipt}`;
        assert.equal(
          (yield* evidence.read(web, "A", receipt).pipe(Effect.flip))._tag,
          "CodeAgentStageError",
        );
      }).pipe(
        Effect.provide(
          Evidence.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Review.layer,
                Stages.layer,
                Layer.mock(Roles.RoleProfiles)({
                  list: () =>
                    Effect.succeed([
                      {
                        id: "r",
                        role: "reviewer" as const,
                        instanceId: "r",
                        model: "m",
                        executable: "/local",
                        testUrl: url,
                      },
                    ]),
                }),
              ),
            ),
            Layer.provideMerge(base),
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
