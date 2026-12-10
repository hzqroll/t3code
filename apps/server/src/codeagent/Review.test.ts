import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CommandId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as Database from "./Database.ts";
import * as Review from "./Review.ts";

const owner = (id: string): AuthenticatedSession => ({
  sessionId: AuthSessionId.make(id),
  subject: "one-time-token",
  method: "dpop-access-token",
  scopes: [AuthOrchestrationOperateScope],
});
const web = owner("web");
const desktop = {
  ...owner("electron"),
  subject: "desktop-bootstrap",
  method: "bearer-access-token",
} as const;
const withDb = (dir: string) => Review.layer.pipe(Layer.provideMerge(Database.layerAt(dir)));
const temp = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped());

it.effect(
  "pairs only an eligible host session, expires single-use codes and revokes owner invitations",
  () =>
    Effect.gen(function* () {
      const dir = yield* temp;
      yield* Effect.gen(function* () {
        const svc = yield* Review.Review;
        assert.deepEqual(yield* svc.read(web), { paired: false });
        assert.equal((yield* svc.invite(web).pipe(Effect.flip)).reason, "owner-required");
        const expired = yield* svc.bootstrap();
        yield* TestClock.adjust("11 minutes");
        assert.equal(
          (yield* svc.claim(web, expired.code).pipe(Effect.flip)).reason,
          "invalid-code",
        );
        const ticket = yield* svc.bootstrap();
        for (const s of [
          { ...web, subject: "mcp-client" },
          { ...web, method: "bearer-access-token" as const },
        ]) {
          assert.equal(
            (yield* svc.claim(s, ticket.code).pipe(Effect.flip)).reason,
            "owner-required",
          );
        }
        yield* svc.claim(web, ticket.code);
        const downgraded = { ...web, scopes: [AuthOrchestrationReadScope] };
        assert.deepEqual(yield* svc.read(downgraded), { paired: false });
        assert.equal((yield* svc.authorize(downgraded).pipe(Effect.flip)).reason, "owner-required");
        assert.equal(
          (yield* svc.claim(desktop, ticket.code).pipe(Effect.flip)).reason,
          "invalid-code",
        );
        assert.equal((yield* svc.bootstrap().pipe(Effect.flip)).reason, "already-paired");
        const second = yield* svc.invite(web);
        yield* svc.unpair(web);
        assert.equal(
          (yield* svc.claim(desktop, second.code).pipe(Effect.flip)).reason,
          "invalid-code",
        );
        assert.deepEqual(yield* svc.read(web), { paired: false });
      }).pipe(Effect.provide(withDb(dir)));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "commits one concurrent decision, rejects stale or expired revisions, and reads both decisions after reopening SQLite",
  () =>
    Effect.gen(function* () {
      const dir = yield* temp;
      const receipt = yield* Effect.gen(function* () {
        const svc = yield* Review.Review;
        const sql = yield* Database.Database;
        yield* svc.claim(web, (yield* svc.bootstrap()).code);
        yield* svc.claim(desktop, (yield* svc.invite(web)).code);
        const model = yield* svc.read(web);
        assert.isTrue(model.paired);
        if (!model.paired) return yield* Effect.die("missing owner review");
        const ref = { revision: model.current.revision, bodyHash: model.current.bodyHash };
        const first = {
          ...ref,
          commandId: CommandId.make("first"),
          decision: "approve",
          note: "",
        } as const;
        const second = { ...first, commandId: CommandId.make("second") };
        for (const s of [owner("ordinary"), { ...web, subject: "mcp-client" }]) {
          assert.equal((yield* svc.decide(s, first).pipe(Effect.flip)).reason, "owner-required");
        }
        const [a, b] = yield* Effect.all([svc.decide(web, first), svc.decide(desktop, second)], {
          concurrency: "unbounded",
        });
        assert.deepEqual(a, b);
        assert.deepEqual(yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM approval_decision`, [
          { n: 1 },
        ]);
        assert.deepEqual(yield* svc.decide(web, first), a);
        assert.equal(
          (yield* svc.decide(web, { ...first, decision: "return" }).pipe(Effect.flip)).reason,
          "command-conflict",
        );
        const edit = {
          ...ref,
          body: "Recheck the restored WebSocket before approving.",
          commandId: CommandId.make("edit"),
        };
        assert.equal(yield* svc.revise(web, edit), 2);
        assert.equal(yield* svc.revise(web, edit), 2);
        assert.equal(
          (yield* svc
            .decide(desktop, { ...second, commandId: CommandId.make("stale") })
            .pipe(Effect.flip)).reason,
          "stale-revision",
        );
        const next = yield* svc.read(desktop);
        if (!next.paired) return yield* Effect.die("lost pair");
        assert.isNull(next.current.receipt);
        const rejection = yield* svc.decide(desktop, {
          revision: 2,
          bodyHash: next.current.bodyHash,
          decision: "return",
          note: "The reconnect check needs two clients.",
          commandId: CommandId.make("returned"),
        });
        yield* svc.revise(web, {
          revision: 2,
          bodyHash: next.current.bodyHash,
          body: "Compare both clients.",
          commandId: CommandId.make("edit2"),
        });
        const latest = yield* svc.read(web);
        if (!latest.paired) return yield* Effect.die("lost pair");
        yield* TestClock.adjust("8 days");
        assert.equal(
          (yield* svc
            .decide(web, {
              ...first,
              revision: 3,
              bodyHash: latest.current.bodyHash,
              commandId: CommandId.make("expired"),
            })
            .pipe(Effect.flip)).reason,
          "stale-revision",
        );
        return rejection;
      }).pipe(Effect.provide(withDb(dir)));
      yield* Effect.gen(function* () {
        const svc = yield* Review.Review;
        const loaded = yield* svc.read(desktop);
        if (!loaded.paired) return yield* Effect.die("lost pair after restart");
        assert.deepEqual(loaded.previous[0]?.receipt, receipt);
        assert.equal(loaded.previous[1]?.receipt?.decision, "approve");
        assert.isNull(loaded.current.receipt);
      }).pipe(Effect.provide(withDb(dir)));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
