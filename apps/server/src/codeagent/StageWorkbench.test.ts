import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CommandId,
  type WorkflowRunStatus,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Workflows from "../workflows/Workflows.ts";
import * as Database from "./Database.ts";
import * as Evidence from "./Evidence.ts";
import * as Review from "./Review.ts";
import * as Roles from "./RoleProfiles.ts";
import * as Stages from "./StageDispatch.ts";
import * as Workbench from "./StageWorkbench.ts";

it.effect(
  "allows a paired owner to select an approved replacement only after the primary attempt ends",
  () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      let status: WorkflowRunStatus = "paused";
      const starts: string[] = [];
      const host = Layer.mock(Workflows.Workflows)({
        start: (_name, _payload, options) =>
          Effect.sync(() => {
            const id = options.idempotencyKey;
            starts.push(id);
            return { runId: id };
          }),
        get: (runId) =>
          Effect.succeed({
            run: {
              runId,
              workflow: Stages.STAGE_WORKFLOW,
              version: 1,
              title: "",
              status,
              detail: null,
              result: null,
              pauses: 0,
              retired: false,
              resumesAt: null,
              parentRunId: null,
              parentStep: null,
              startedAt: "2026-01-01",
              updatedAt: "2026-01-01",
              endedAt: null,
            },
            steps: [],
            references: [],
          }),
      });
      const policies = Layer.mock(Roles.RoleProfiles)({
        resolve: (id, role) =>
          ["primary", "approved-spare"].includes(id) && role === "author"
            ? Effect.succeed({
                id,
                role,
                instanceId: id,
                model: "local",
                project: "work",
                policyId: id,
              })
            : Effect.fail(
                new Stages.StageError({
                  message: "This role has no matching approved profile on the host.",
                }),
              ),
      });
      const domain = Workbench.layer.pipe(
        Layer.provideMerge(
          Evidence.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(Review.layer, Stages.layer, policies)),
            Layer.provideMerge(Database.layerAt(dir)),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const review = yield* Review.Review,
          workbench = yield* Workbench.StageWorkbench,
          host = yield* Workflows.Workflows;
        const web = {
          subject: "one-time-token",
          method: "browser-session-cookie",
          sessionId: AuthSessionId.make("paired"),
          scopes: [AuthOrchestrationOperateScope],
        } as const;
        yield* review.claim(web, (yield* review.bootstrap()).code);
        const snapshot = yield* review.read(web);
        if (!snapshot.paired) return yield* Effect.die("The owner was not paired.");
        const current = {
          revision: snapshot.current.revision,
          bodyHash: snapshot.current.bodyHash,
        };
        yield* review.decide(web, {
          ...current,
          commandId: CommandId.make("approve"),
          decision: "approve",
          note: "",
        });
        const primary = {
          ...current,
          generation: 1,
          role: "author",
          profileId: "primary",
        } as const;
        const replacement = { ...primary, generation: 2, profileId: "approved-spare" };
        const first = yield* workbench.start(web, primary, host);
        assert.equal(yield* workbench.start(web, primary, host), first);
        assert.equal(
          (yield* workbench.start(web, replacement, host).pipe(Effect.flip)).reason,
          "stage-unavailable",
        );
        status = "cancelled";
        assert.equal(
          (yield* workbench
            .start(web, { ...replacement, profileId: "unknown" }, host)
            .pipe(Effect.flip)).reason,
          "stage-unavailable",
        );
        assert.equal(
          (yield* workbench
            .start({ ...web, sessionId: AuthSessionId.make("other") }, replacement, host)
            .pipe(Effect.flip)).reason,
          "owner-required",
        );
        const second = yield* workbench.start(web, replacement, host);
        assert.notEqual(first, second);
        assert.equal(yield* workbench.start(web, replacement, host), second);
        assert.deepEqual(starts, [first, second]);
      }).pipe(Effect.provide(Layer.merge(domain, host)));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
