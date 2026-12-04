import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Database from "./Database.ts";
import * as Stages from "./StageDispatch.ts";
import * as Workflows from "../workflows/Workflows.ts";

it.effect(
  "reopens the durable outbox and redelivers the same pinned host key after a lost receipt",
  () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const business = Stages.layer.pipe(Layer.provideMerge(Database.layerAt(dir)));
      const request: Stages.Assignment = {
        revision: 1,
        bodyHash: "a".repeat(64),
        role: "author",
        generation: 1,
        project: "sample",
        instanceId: "local-author",
        model: "sample-model",
        policyId: "author-v1",
      };
      const starts: Array<{ name: string; key: string; version: number | undefined }> = [];
      let loseReply = true;
      const host = Layer.mock(Workflows.Workflows)({
        start: (name, _input, options) =>
          Effect.gen(function* () {
            starts.push({ name, key: options.idempotencyKey, version: options.version });
            if (loseReply) {
              loseReply = false;
              return yield* new Workflows.WorkflowInputError({
                problem: "Lost reply after host accepted the run.",
              });
            }
            return { runId: "host-1" };
          }),
      });
      const id = yield* Effect.gen(function* () {
        const sql = yield* Database.Database;
        yield* sql`INSERT INTO artifact_revision VALUES(1,${request.bodyHash},'Sample',9999999999999)`;
        const service = yield* Stages.StageDispatch;
        assert.equal(
          (yield* service.prepare(request).pipe(Effect.flip))._tag,
          "CodeAgentStageError",
        );
        yield* sql`INSERT INTO owner_session_grant VALUES('session','owner','global',9999999999999,NULL)`;
        yield* sql`INSERT INTO approval_decision VALUES(1,'approved','approve','',1,'owner','session')`;
        const id = yield* service.prepare(request);
        assert.equal(yield* service.prepare(request), id);
        assert.equal(
          (yield* service.prepare({ ...request, model: "changed" }).pipe(Effect.flip))._tag,
          "CodeAgentStageError",
        );
        yield* service.deliver(id).pipe(Effect.flip);
        const before = yield* service.get(id);
        assert.isNull(before.hostRunId);
        return id;
      }).pipe(Effect.provide(Layer.merge(business, host)));
      yield* Effect.gen(function* () {
        const service = yield* Stages.StageDispatch;
        yield* service.recover();
        assert.equal((yield* service.get(id)).hostRunId, "host-1");
        yield* service.bindThread(id, "host-1", "thread-A");
        assert.equal((yield* service.forRun("host-1")).threadId, "thread-A");
        assert.equal(
          (yield* service.bindThread(id, "host-2", "thread-B").pipe(Effect.flip))._tag,
          "CodeAgentStageError",
        );
        assert.deepEqual(yield* service.recover(), []);
        assert.deepEqual(
          starts,
          [0, 1].map(() => ({ name: Stages.STAGE_WORKFLOW, key: id, version: 1 })),
        );
      }).pipe(Effect.provide(Layer.merge(business, host)));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
