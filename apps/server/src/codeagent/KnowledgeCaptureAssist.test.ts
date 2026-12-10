import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { CommandId, type CodeAgentCaptureAdvice } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { expect } from "vite-plus/test";
import * as Database from "./Database.ts";
import * as Capture from "./KnowledgeCapture.ts";
import { readCaptureAdvice, runCaptureAdvice } from "./KnowledgeCaptureAssist.ts";

it.live(
  "reviews only shared evidence, claims one model call, freezes its result and never publishes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* Effect.gen(function* () {
        const db = yield* Database.Database;
        yield* db`INSERT INTO development_project VALUES('project','One'),('other','Other')`;
        const content = {
          title: "Month of settlement",
          body: "Use the settlement month.",
          source: "Approved for project reviewers",
          category: "business-rule" as const,
          applicability: "Work spanning two months",
          decisionUse: "Choose its reporting month",
        };
        const d = yield* Capture.upsertCaptureDraft(
          db,
          "project",
          {
            kind: "chat",
            key: "source",
            summary: content.source,
            privateLocator: "DO-NOT-SEND-THREAD-TITLE",
          },
          content,
        );
        const input = {
          projectId: d.projectId,
          draftId: d.id,
          reviewedHash: d.reviewedHash,
          references: [],
        };
        const advice: CodeAgentCaptureAdvice = {
          disposition: "new",
          rationale: "Different month",
          suggestedBody: "Use settlement.",
          references: [],
          example: "Created in January and settled in February → February.",
        };
        const started = yield* Deferred.make<void>(),
          resume = yield* Deferred.make<void>();
        const prompts: string[] = [];
        const generate = Effect.fnUntraced(function* (prompt: string) {
          prompts.push(prompt);
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(resume);
          return advice;
        });
        const run = yield* Effect.forkChild(runCaptureAdvice(db, input, "test/model", generate));
        yield* Deferred.await(started);
        expect((yield* runCaptureAdvice(db, input, "test/model", generate)).status).toBe("running");
        yield* Capture.writeCaptureDraft(db, d.projectId, "reviewer", {
          projectId: d.projectId,
          draftId: d.id,
          action: "edit",
          expectedRevision: d.revision,
          commandId: CommandId.make("new"),
          content: { ...content, body: "Owner changed this rule." },
        });
        yield* Deferred.succeed(resume, undefined);
        const old = yield* Fiber.join(run);
        expect(old).toMatchObject({ status: "completed", stale: true });
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain(content.body);
        expect(prompts[0]).not.toContain("DO-NOT-SEND-THREAD-TITLE");
        expect((yield* readCaptureAdvice(db, d.projectId, d.id))[0]).toEqual(old);
        const current = yield* Capture.getCaptureDraft(db, d.projectId, d.id);
        expect(current.content.body).toBe("Owner changed this rule.");
        expect(current.release).toBeNull();
        const fresh = { ...input, reviewedHash: current.reviewedHash };
        const invented = {
          ...advice,
          disposition: "covered" as const,
          references: [{ key: "foreign", version: 7 }],
        };
        expect(
          (yield* runCaptureAdvice(db, fresh, "test/model", () => Effect.succeed(invented))).status,
        ).toBe("failed");
        expect(
          (yield* runCaptureAdvice(db, fresh, "test/model", () => Effect.die("auto-retried")))
            .status,
        ).toBe("failed");
        const crashed = yield* runCaptureAdvice(db, { ...fresh, retry: true }, "test/model", () =>
          Effect.die("provider stopped unexpectedly"),
        );
        expect(crashed.status).toBe("failed");
        expect((yield* readCaptureAdvice(db, d.projectId, d.id))[0]?.status).toBe("failed");
        const retried = yield* runCaptureAdvice(db, { ...fresh, retry: true }, "test/model", () =>
          Effect.succeed(advice),
        );
        expect(retried).toMatchObject({ status: "completed", stale: false });
        expect(
          (yield* runCaptureAdvice(db, fresh, "test/model", () =>
            Effect.die("duplicate model call"),
          )).id,
        ).toBe(retried.id);
        expect(
          (yield* runCaptureAdvice(db, { ...fresh, projectId: "other" }, "test/model", () =>
            Effect.die("different project"),
          ).pipe(Effect.flip)).reason,
        ).toBe("stale-revision");
        expect(yield* db`SELECT id FROM governance_asset`).toHaveLength(0);
        const rule = yield* Capture.upsertCaptureDraft(
          db,
          "project",
          { kind: "document", key: "rules", summary: "Approved design" },
          content,
        );
        const rulePublication = yield* Capture.writeCaptureDraft(db, "project", "owner", {
          action: "approve",
          projectId: "project",
          draftId: rule.id,
          commandId: CommandId.make("publish-rule"),
          expectedRevision: rule.revision,
          reviewedHash: rule.reviewedHash,
          confirm: true,
        });
        const pinned = { key: rulePublication.release!.key, version: 1 };
        const counter = yield* Capture.upsertCaptureDraft(
          db,
          "project",
          {
            kind: "acceptance",
            key: "recorded",
            summary: "Receipt A",
            condition: "Receipt missing",
            actual: "Returned",
          },
          { ...content, expectedAction: "" },
        );
        const adviceInput = {
          projectId: "project",
          draftId: counter.id,
          reviewedHash: counter.reviewedHash,
          references: [pinned],
        };
        const insufficient = yield* runCaptureAdvice(db, adviceInput, "test/model", (prompt) => {
          expect(prompt).toContain(pinned.key);
          return Effect.succeed({ ...advice, disposition: "revise", references: [pinned] });
        });
        expect(insufficient.advice).toMatchObject({
          disposition: "insufficient",
          suggestedBody: "",
        });
        expect(
          (yield* runCaptureAdvice(
            db,
            { ...adviceInput, references: [{ ...pinned, version: 2 }] },
            "test/model",
            () => Effect.die("foreign version"),
          ).pipe(Effect.flip)).reason,
        ).toBe("stale-revision");
        expect(
          (yield* Capture.getCaptureDraft(db, counter.projectId, counter.id)).release,
        ).toBeNull();
        yield* db`INSERT INTO knowledge_vault_project(project_id,configured_path,initialized_identity)
          VALUES('project','/moved','new-inode') ON CONFLICT(project_id) DO UPDATE SET
          configured_path=excluded.configured_path,initialized_identity=excluded.initialized_identity`;
        expect((yield* readCaptureAdvice(db, "project", counter.id))[0]?.id).toBe(insufficient.id);
        const bindingReview = yield* runCaptureAdvice(
          db,
          { ...adviceInput, references: [] },
          "test/model",
          () =>
            db`UPDATE knowledge_vault_project SET imported_project='another-knowledge-project' WHERE project_id='project'`.pipe(
              Effect.orDie,
              Effect.as(advice),
            ),
        ).pipe(Effect.flip);
        expect(bindingReview.reason).toBe("stale-revision");
        expect(yield* readCaptureAdvice(db, "project", counter.id)).toEqual([]);
      }).pipe(Effect.provide(Database.layerAt(dir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
