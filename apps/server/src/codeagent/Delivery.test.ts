import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  type CodeAgentCandidate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { test } from "vite-plus/test";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as Database from "./Database.ts";
import * as Delivery from "./Delivery.ts";
import {
  blocked,
  DeliveryForge,
  type DeliveryIntent,
  reconcileDescription,
} from "./DeliveryForge.ts";
import * as Review from "./Review.ts";

test("updates only the approved request receipt and refuses missing or duplicate ownership markers", () => {
  const intent: DeliveryIntent = {
    requestId: "request",
    approval: "new-decision",
    reportHash: "a".repeat(64),
    receiptIds: ["new-receipt"],
    repository: "github.com/owner/repo",
    candidate: {
      repositoryId: "repo",
      repositoryVersion: 1,
      baseBranch: "main",
      baseSha: "b".repeat(40),
      branch: "codeagent/" + "1".repeat(32),
      sha: "c".repeat(40),
      worktree: "/assigned",
      summary: "Pilot",
      checks: [],
    },
  };
  const prior = [
    "User description",
    "codeAgent request: request",
    "Final approval: previous",
    "Approved report: " + "d".repeat(64),
    "Candidate: " + "e".repeat(40),
    "Evidence receipts: previous-receipt",
    "User follow-up",
  ].join("\r\n");
  const next = reconcileDescription(prior, intent);
  assert.equal(
    next,
    prior
      .replace("Final approval: previous", "Final approval: new-decision")
      .replace("d".repeat(64), intent.reportHash)
      .replace("e".repeat(40), intent.candidate.sha)
      .replace("previous-receipt", "new-receipt"),
  );
  assert.isNull(
    reconcileDescription(
      prior.replace("codeAgent request: request", "codeAgent request: other"),
      intent,
    ),
  );
  assert.isNull(reconcileDescription(prior + "\r\ncodeAgent request: request", intent));
});

it.effect(
  "recovers partial multi-repository delivery, reuses created PRs after a lost reply and blocks stale approvals",
  () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const paired: AuthenticatedSession = {
        sessionId: AuthSessionId.make("owner"),
        subject: "one-time-token",
        method: "dpop-access-token",
        scopes: [AuthOrchestrationOperateScope],
      };
      const input = { requestId: "request", decisionId: "final-v1" };
      let decisionId = input.decisionId;
      const candidates = ["front", "back"].map((id, i) => ({
        candidate: {
          repositoryId: id,
          repositoryVersion: 1,
          worktree: "/work/" + id,
          baseBranch: "main",
          baseSha: "a".repeat(40),
          branch: "codeagent/" + id,
          sha: (i ? "b" : "c").repeat(40),
          summary: id,
          checks: [],
        } satisfies CodeAgentCandidate,
        repository: "github.com/example/" + id,
      }));
      const remotes = new Map<string, number>();
      const observed: string[] = [];
      let lost = true;
      let drift = false;
      const forge = DeliveryForge.of({
        ensurePull: Effect.fnUntraced(function* (intent: DeliveryIntent) {
          const key = intent.candidate.repositoryId;
          const existing = remotes.get(key);
          if (existing) return existing;
          const number = remotes.size + 1;
          remotes.set(key, number);
          if (key === "front" && lost) {
            lost = false;
            return yield* blocked("Creation response lost");
          }
          return number;
        }),
        observePull: Effect.fnUntraced(function* (intent: DeliveryIntent, number: number) {
          observed.push(intent.candidate.repositoryId);
          if (drift && intent.candidate.repositoryId === "back")
            return yield* blocked("Source has moved");
          return {
            repository: intent.repository,
            number,
            url: `https://${intent.repository}/pull/${number}`,
            sourceBranch: intent.candidate.branch,
            targetBranch: intent.candidate.baseBranch,
            sourceSha: intent.candidate.sha,
            observedAt: 1,
          };
        }),
      });
      const layer = Layer.effect(
        Delivery.Delivery,
        Delivery.make(() =>
          Effect.succeed({
            ...input,
            decisionId,
            routeVersion: 1,
            reportHash: "approved-report",
            receiptIds: ["round1", "round2"],
            candidates,
          }),
        ),
      ).pipe(
        Layer.provide(Layer.succeed(DeliveryForge, forge)),
        Layer.provideMerge(Review.layer),
        Layer.provideMerge(Database.layerAt(dir)),
      );
      const setup = Effect.gen(function* () {
        const review = yield* Review.Review;
        yield* review.claim(paired, (yield* review.bootstrap()).code);
        const delivery = yield* Delivery.Delivery;
        assert.equal(
          (yield* delivery
            .reconcile({ ...paired, sessionId: AuthSessionId.make("guest") }, input)
            .pipe(Effect.flip)).reason,
          "owner-required",
        );
        assert.equal(remotes.size, 0);
        const partial = yield* delivery.reconcile(paired, input);
        assert.equal(partial.status, "partial");
        assert.equal(partial.verifiedAt, null);
        assert.equal(partial.repositories.filter((row) => row.pull).length, 1);
        assert.equal(remotes.size, 2);
      });
      yield* Effect.scoped(Effect.provide(setup, layer));
      yield* Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const delivery = yield* Delivery.Delivery;
            assert.equal((yield* delivery.read(paired, input))?.status, "partial");
            observed.length = 0;
            const result = yield* delivery.reconcile(paired, input);
            assert.equal(result.status, "delivered");
            assert.deepEqual(observed, ["back", "front", "back", "front"]);
            assert.equal(remotes.size, 2);
            drift = true;
            const changed = yield* delivery.reconcile(paired, input);
            assert.equal(changed.status, "partial");
            assert.equal(changed.repositories[0]?.status, "blocked");
            assert.equal(changed.verifiedAt, null);
            assert.equal(changed.repositories[0]?.pull?.number, 1);
            decisionId = "final-v2";
            const count = observed.length;
            assert.equal(
              (yield* delivery.reconcile(paired, input).pipe(Effect.flip)).reason,
              "stage-unavailable",
            );
            assert.equal(observed.length, count);
          }),
          layer,
        ),
      );
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
