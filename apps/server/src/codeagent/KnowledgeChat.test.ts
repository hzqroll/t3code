import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { expect } from "vite-plus/test";
import * as Database from "./Database.ts";
import { getCaptureDraft, upsertCaptureDraft, writeCaptureDraft } from "./KnowledgeCapture.ts";
import {
  captureChatSelection,
  readOwnChatExcerpt,
  readChatReceipts,
  selectChatSource,
  validateChatOrigin,
} from "./KnowledgeChat.ts";

it.live(
  "pins the selected occurrence, checks the live message, and only shares the acknowledged project copy",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* Effect.gen(function* () {
        const db = yield* Database.Database;
        yield* db`CREATE TABLE projection_projects(project_id TEXT PRIMARY KEY,workspace_root TEXT,deleted_at TEXT)`;
        yield* db`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT,project_id TEXT,deleted_at TEXT)`;
        yield* db`CREATE TABLE orchestration_v2_projection_messages(message_id TEXT,thread_id TEXT,payload_json TEXT,role TEXT,streaming INTEGER,updated_at TEXT)`;
        yield* db`INSERT INTO development_project VALUES('p','Settlement'),('q','Second project')`;
        yield* db`INSERT INTO development_repository VALUES('repo','p',1,'Code','/demo/project','main')`;
        yield* db`INSERT INTO projection_projects VALUES('chat-project','/demo/project',NULL)`;
        yield* db`INSERT INTO orchestration_v2_projection_threads VALUES('thread','chat-project',NULL)`;
        const text = "Private preamble. Use settlement date. Use settlement date.";
        const ref = { threadId: ThreadId.make("thread"), messageId: MessageId.make("msg") };
        yield* db`INSERT INTO orchestration_v2_projection_messages VALUES('msg','thread',${JSON.stringify({ text })},'user',0,'2026-12-09T00:00:00.000Z')`;
        const selection = yield* selectChatSource(db, db, ref);
        expect(selection.suggestedProjectId).toBe("p");
        const excerpt = "Use settlement date.";
        const input = {
          ...ref,
          projectId: "p",
          start: text.lastIndexOf(excerpt),
          sourceHash: selection.sourceHash,
          excerpt,
          publicSource: "December accounting decision",
        };
        const draft = yield* captureChatSelection(db, db, "author", input);
        expect(draft.status).toBe("incomplete");
        expect(JSON.stringify(draft)).not.toMatch(/Private preamble|chat-project/);
        expect((yield* captureChatSelection(db, db, "author", input)).id).toBe(draft.id);
        const otherOccurrence = yield* captureChatSelection(db, db, "author", {
          ...input,
          start: text.indexOf(excerpt),
        });
        expect(otherOccurrence.id).not.toBe(draft.id);
        expect(
          (yield* captureChatSelection(db, db, "author", { ...input, projectId: "q" })).id,
        ).not.toBe(draft.id);
        expect(yield* readOwnChatExcerpt(db, db, "another reviewer", "p", draft.id)).toBeNull();
        expect(yield* readOwnChatExcerpt(db, db, "author", "p", draft.id)).toBe(excerpt);
        expect((yield* selectChatSource(db, db, ref)).captures).toHaveLength(3);
        const batch = {
          threadId: ref.threadId,
          messageIds: [ref.messageId, MessageId.make("missing")],
        };
        const links = yield* readChatReceipts(db, db, batch, { drafts: true, published: true });
        expect(links).toHaveLength(3);
        expect(links).toContainEqual({
          messageId: ref.messageId,
          projectId: "p",
          projectName: "Settlement",
          category: "business-rule",
          kind: "draft",
          draftId: draft.id,
          state: "open",
        });
        expect(yield* readChatReceipts(db, db, batch, { drafts: false, published: true })).toEqual(
          [],
        );
        const edited = yield* writeCaptureDraft(db, "p", "author", {
          projectId: "p",
          draftId: draft.id,
          action: "edit",
          commandId: CommandId.make("complete-receipt"),
          expectedRevision: draft.revision,
          content: {
            ...draft.content,
            applicability: "During project reporting",
            decisionUse: "Choose the reporting period",
          },
        });
        const approved = yield* writeCaptureDraft(
          db,
          "p",
          "author",
          {
            projectId: "p",
            draftId: draft.id,
            action: "approve",
            commandId: CommandId.make("publish-receipt"),
            expectedRevision: edited.revision,
            reviewedHash: edited.reviewedHash,
            confirm: true,
          },
          () => validateChatOrigin(db, db, "p", draft.id),
        );
        const approvedLink = {
          kind: "published",
          projectId: "p",
          projectName: "Settlement",
          messageId: ref.messageId,
          category: "business-rule",
          proposalId: approved.release!.proposalId,
          version: 1,
        };
        const revision = yield* upsertCaptureDraft(
          db,
          "p",
          {
            kind: "document",
            key: "later-approved-policy",
            summary: "Revised policy",
            targetKey: approved.key,
            targetVersion: 1,
          },
          { ...edited.content, body: "Revised calculation for version two." },
        );
        const next = yield* writeCaptureDraft(db, "p", "author", {
          projectId: "p",
          draftId: revision.id,
          action: "approve",
          commandId: CommandId.make("later-version"),
          expectedRevision: revision.revision,
          reviewedHash: revision.reviewedHash,
          confirm: true,
        });
        expect(next.release?.version).toBe(2);
        expect(yield* readChatReceipts(db, db, batch, { drafts: false, published: true })).toEqual([
          approvedLink,
        ]);
        expect(
          yield* readChatReceipts(db, db, batch, { drafts: true, published: true }),
        ).toContainEqual(approvedLink);
        expect(
          yield* readChatReceipts(
            db,
            db,
            { ...batch, threadId: ThreadId.make("different") },
            { drafts: true, published: true },
          ),
        ).toEqual([]);
        const privateOnly = yield* readChatReceipts(db, db, batch, {
          drafts: true,
          published: false,
        });
        expect(privateOnly).toHaveLength(2);
        expect(privateOnly.every((receipt) => receipt.kind === "draft")).toBe(true);
        const ignored = yield* writeCaptureDraft(db, "p", "author", {
          action: "ignore",
          projectId: "p",
          draftId: otherOccurrence.id,
          commandId: CommandId.make("ignore-other"),
          expectedRevision: otherOccurrence.revision,
        });
        const restore = {
          action: "restore",
          projectId: "p",
          draftId: ignored.id,
          commandId: CommandId.make("restore-other"),
          expectedRevision: ignored.revision,
        } as const;
        yield* db`UPDATE orchestration_v2_projection_messages SET updated_at='2026-12-10T00:00:00.000Z'`;
        expect((yield* Effect.flip(captureChatSelection(db, db, "author", input))).message).toMatch(
          /changed/,
        );
        expect((yield* Effect.flip(validateChatOrigin(db, db, "p", draft.id))).message).toMatch(
          /changed/,
        );
        yield* db`UPDATE orchestration_v2_projection_threads SET deleted_at='now'`;
        expect((yield* Effect.flip(selectChatSource(db, db, ref))).message).toMatch(/unavailable/);
        expect(
          (yield* Effect.flip(
            writeCaptureDraft(db, "p", "author", restore, () =>
              validateChatOrigin(db, db, "p", ignored.id),
            ),
          )).message,
        ).toMatch(/unavailable/);
        const remainsIgnored = yield* getCaptureDraft(db, "p", ignored.id);
        expect(remainsIgnored.status).toBe("ignored");
        expect(remainsIgnored.revision).toBe(ignored.revision);
        expect(yield* readChatReceipts(db, db, batch, { drafts: true, published: true })).toEqual(
          [],
        );
      }).pipe(Effect.provide(Database.layerAt(dir)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
