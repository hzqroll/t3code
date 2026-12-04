import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Database from "./Database.ts";
import * as Roles from "./RoleProfiles.ts";
import * as Access from "./StageAccess.ts";
import * as Stages from "./StageDispatch.ts";

it.effect(
  "pins each authorized role to one thread across retries and checks the live host before tool use",
  () =>
    Effect.gen(function* () {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const url = "http://127.0.0.1:3344/review";
      const profiles = (["author", "reviewer"] as const).map((role) => ({
        role,
        id: role,
        instanceId: role,
        model: "approved",
        executable: "/bin/sh",
        testUrl: url,
      }));
      const roles = Layer.mock(Roles.RoleProfiles)({
        list: () => Effect.succeed(profiles),
        resolve: (id, role) =>
          Effect.succeed({
            id,
            role,
            instanceId: id,
            model: "approved",
            project: "project-" + id,
            policyId: "policy-" + id,
          }),
      });
      const hostLayer = NodeSqliteClient.layer({
        filename: (yield* Path.Path).join(directory, "host.sqlite"),
      });
      const services = Access.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            roles,
            hostLayer,
            Stages.layer.pipe(Layer.provideMerge(Database.layerAt(directory))),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const db = yield* Database.Database,
          host = yield* SqlClient.SqlClient,
          stages = yield* Stages.StageDispatch,
          access = yield* Access.StageAccess;
        yield* host`CREATE TABLE workflow_runs(run_id TEXT PRIMARY KEY,workflow TEXT,version INTEGER,idempotency_key TEXT,status TEXT)`;
        yield* db`INSERT INTO artifact_revision VALUES(1,'approved-hash','Confirm the test page',9999999999999)`;
        yield* db`INSERT INTO owner_session_grant VALUES('test','owner','global',9999999999999,NULL)`;
        yield* db`INSERT INTO approval_decision VALUES(1,'decision','approve','',1,'owner','test')`;
        for (const { role } of profiles) {
          const project = "project-" + role,
            run = "run-" + role,
            thread = Access.ROLE_THREAD_PREFIX + role;
          const id = yield* stages.prepare({
            revision: 1,
            bodyHash: "approved-hash",
            role,
            generation: 1,
            project,
            instanceId: role,
            model: "approved",
            policyId: "policy-" + role,
          });
          yield* host`INSERT INTO workflow_runs VALUES(${run},${Stages.STAGE_WORKFLOW},${Stages.STAGE_VERSION},${id},'waiting')`;
          yield* access.assignment(id, run);
          assert.equal(yield* access.beforeLaunch(run, thread, project, role, "approved"), thread);
          assert.equal(
            yield* access.beforeLaunch(run, thread + "-retry", project, role, "approved"),
            thread,
          );
          assert.equal(
            (yield* access.beforeLaunch(run, thread, "other", role, "approved").pipe(Effect.flip))
              ._tag,
            "CodeAgentStageError",
          );
          assert.isTrue(yield* access.allow(thread, "t3_submit_output", {}));
          assert.isFalse(yield* access.allow(thread, "terminal_exec", {}));
          assert.equal(yield* access.allow(thread, "preview_open", { url }), role === "reviewer");
          assert.equal(
            yield* access.allow(thread, "preview_snapshot", undefined),
            role === "reviewer",
          );
          assert.equal(
            yield* access.allow(thread, "preview_act", { action: "click" }),
            role === "reviewer",
          );
          assert.isFalse(
            yield* access.allow(thread, "preview_open", { url, profileId: "default" }),
          );
          assert.isFalse(
            yield* access.allow(thread, "preview_open", { url: "https://example.org/" }),
          );
          assert.isFalse(
            yield* access.allow(thread, "preview_act", { action: "click", tabId: "other" }),
          );
          assert.isFalse(yield* access.allow(thread, "preview_act", { action: "upload" }));
          if (role === "reviewer") {
            assert.equal(
              (yield* access.finish(id, run, thread).pipe(Effect.flip))._tag,
              "CodeAgentStageError",
            );
            yield* db`INSERT INTO browser_action VALUES('click',${id},'tab',${url},'host',1)`;
            yield* db`INSERT INTO browser_evidence VALUES('click',2,'digest',1,1,X'00')`;
          }
          yield* access.finish(id, run, thread);
          yield* host`UPDATE workflow_runs SET status='cancelled' WHERE run_id=${run}`;
          assert.isFalse(yield* access.allow(thread, "t3_submit_output", {}));
        }
      }).pipe(Effect.provide(services));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
