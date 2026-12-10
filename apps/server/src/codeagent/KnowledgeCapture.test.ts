// @effect-diagnostics nodeBuiltinImport:off -- The integration fixture registers a real local repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodeAgentRequestError,
  CommandId,
  type CodeAgentCaptureContent,
  type CodeAgentCaptureDraft,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";
import * as Database from "./Database.ts";
import * as Capture from "./KnowledgeCapture.ts";
import * as Vault from "./KnowledgeVault.ts";
import { captureKnowledgeContext } from "./KnowledgeContext.ts";

const content: CodeAgentCaptureContent = {
  title: "交付签收",
  body: "# 交付签收\n\n先核对回执。",
  source: "项目交付验收约定",
  category: "acceptance-rule",
  applicability: "收件时",
  decisionUse: "决定是否签收",
  reviewWhen: "回执表单变化时",
};
const approve = (draft: CodeAgentCaptureDraft, id: string) => ({
  projectId: draft.projectId,
  draftId: draft.id,
  expectedRevision: draft.revision,
  commandId: CommandId.make(id),
  action: "approve" as const,
  reviewedHash: draft.reviewedHash,
  confirm: true,
});
const edit = (draft: CodeAgentCaptureDraft, id: string, fields: CodeAgentCaptureContent) => ({
  projectId: draft.projectId,
  draftId: draft.id,
  expectedRevision: draft.revision,
  commandId: CommandId.make(id),
  action: "edit" as const,
  content: fields,
});

it.live(
  "pins evidence, approval and historical versions; an interrupted writeback resumes on the same revision",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const repo = path.join(dir, "checkout");
      const stateDir = path.join(dir, "state");
      yield* fs.makeDirectory(repo);
      const git = NodeUtil.promisify(NodeChildProcess.execFile);
      yield* Effect.promise(async () => {
        await git("git", ["init", "-b", "main"], { cwd: repo });
        await git(
          "git",
          [
            "-c",
            "user.name=Capture Test",
            "-c",
            "user.email=capture@example.test",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "fixture",
          ],
          { cwd: repo },
        );
        await git("git", ["remote", "add", "origin", "https://example.test/capture/repo"], {
          cwd: repo,
        });
      });
      const v1 = yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database.Database;
          yield* db`INSERT INTO development_project VALUES('p','Project'),('other','Other')`;
          const source = {
            kind: "author" as const,
            key: "candidate:abc:0",
            summary: "Author finding",
          };
          const entry = yield* Capture.upsertCaptureDraft(db, "p", source, content);
          expect(
            yield* Capture.upsertCaptureDraft(db, "p", source, { ...content, body: "replayed" }),
          ).toEqual(entry);
          expect((yield* Capture.listCaptureDrafts(db, { projectId: "other" })).items).toEqual([]);
          const revoked = () =>
            Effect.fail(
              new CodeAgentRequestError({
                reason: "owner-required",
                message: "Original evidence access was revoked.",
              }),
            );
          const denied = yield* Effect.flip(
            Capture.writeCaptureDraft(db, "p", "Alice", approve(entry, "denied"), revoked),
          );
          expect(denied.reason).toBe("owner-required");
          expect(yield* db`SELECT version FROM governance_asset`).toEqual([]);
          const renamed = yield* Capture.writeCaptureDraft(
            db,
            "p",
            "Alice",
            edit(entry, "rename", { ...content, title: "缺号时的签收规则" }),
          );
          const command = approve(renamed, "accept");
          const results = yield* Effect.all(
            [
              Capture.writeCaptureDraft(db, "p", "Alice", command),
              Capture.writeCaptureDraft(db, "p", "Bob", {
                ...command,
                commandId: CommandId.make("other-device"),
              }),
            ],
            { concurrency: "unbounded" },
          );
          const approved = results[0];
          expect(approved.release?.version).toBe(1);
          expect(results[1].release?.proposalId).toBe(approved.release?.proposalId);
          expect(approved.writeback).toBe("pending");
          expect((yield* Capture.readCaptureCommand(db, "p", "Alice", "accept"))?.release).toEqual(
            approved.release,
          );
          expect(yield* Capture.readCaptureCommand(db, "p", "Bob", "accept")).toBeNull();
          expect(yield* Capture.readCaptureCommand(db, "other", "Alice", "accept")).toBeNull();
          expect(approved.release?.content.capture?.reviewWhen).toBe(content.reviewWhen);
          expect(
            (yield* Capture.writeCaptureDraft(db, "p", "Alice", command, revoked)).release,
          ).toEqual(approved.release);
          expect(
            (yield* Effect.flip(
              Capture.writeCaptureDraft(db, "p", "Alice", { ...command, confirm: false }),
            )).reason,
          ).toBe("command-conflict");
          expect(
            yield* Capture.readCaptureVersion(db, "other", approved.release!.proposalId),
          ).toBeNull();
          expect(yield* db`SELECT version FROM governance_asset`).toEqual([{ version: 1 }]);
          return approved;
        }).pipe(Effect.provide(Database.layerAt(stateDir))),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database.Database;
          yield* db`INSERT INTO development_repository VALUES('repo','p',1,'Repo',${repo},'main')`;
          const retried = yield* Capture.writeCaptureDraft(db, "p", "Alice", {
            ...approve(v1, "retry"),
            action: "retry-writeback",
          });
          expect(retried.writeback).toBe("written");
          expect(retried.release).toEqual(v1.release);
          const vault = yield* Vault.getKnowledgeVault(db, "p");
          expect(vault.available[0]?.title).toBe("缺号时的签收规则");
          const filename = path.join(vault.rootPath!, vault.available[0]!.path!);
          expect(path.basename(filename)).toBe("缺号时的签收规则.md");
          expect(yield* fs.readFileString(filename)).toContain("codeagent-version: 1");

          const source = {
            kind: "acceptance" as const,
            key: "baseline/two",
            summary: "验收回执二",
            condition: "两个编号都为空",
            actual: "直接签收",
            targetKey: v1.key,
            targetVersion: 1,
          };
          const draft = yield* Capture.upsertCaptureDraft(db, "p", source, {
            ...content,
            body: "不得把这个占位动作发布",
          });
          expect(draft.status).toBe("incomplete");
          expect(
            (yield* Effect.flip(
              Capture.writeCaptureDraft(db, "p", "Alice", approve(draft, "missing")),
            )).reason,
          ).toBe("stale-revision");
          const invalid = yield* Capture.writeCaptureDraft(
            db,
            "p",
            "Alice",
            edit(draft, "punctuation-only", { ...content, expectedAction: "！！！" }),
          );
          expect(invalid.status).toBe("incomplete");
          expect(invalid.previewBody).toBe("");
          expect(
            (yield* Effect.flip(
              Capture.writeCaptureDraft(db, "p", "Alice", approve(invalid, "invalid-action")),
            )).reason,
          ).toBe("stale-revision");
          // Older draft lists cached readiness before validating the business action.
          yield* db`UPDATE knowledge_capture_draft SET ready=1 WHERE id=${invalid.id}`;
          const list = yield* Capture.listCaptureDrafts(db, { projectId: "p", kind: "acceptance" });
          expect(list.items.find((item) => item.id === invalid.id)?.status).toBe("incomplete");
          const ready = yield* Capture.writeCaptureDraft(
            db,
            "p",
            "Alice",
            edit(invalid, "edit", { ...content, expectedAction: "退回核对编号" }),
          );
          expect(ready.previewBody).toContain("动作：退回核对编号");
          expect(ready.previewBody).not.toContain("占位动作");
          expect(
            (yield* Effect.flip(
              Capture.writeCaptureDraft(db, "p", "Alice", edit(draft, "stale-edit", content)),
            )).reason,
          ).toBe("stale-revision");

          const revision = yield* Capture.writeCaptureDraft(
            db,
            "p",
            "Alice",
            approve(ready, "accept-v2"),
          );
          expect(revision.release?.version).toBe(2);
          expect(revision.release?.title).toBe("交付签收");
          const updatedVault = yield* Vault.syncKnowledgeVault(db, "p");
          expect(updatedVault.revisions).toHaveLength(0);
          expect(updatedVault.available.map((card) => card.path)).toEqual([
            vault.available[0]!.path,
          ]);
          expect(revision.release?.content.body).toBe(ready.previewBody);
          expect(yield* fs.readFileString(filename)).toContain("动作：退回核对编号");
          expect((yield* Capture.getCaptureDraft(db, "p", v1.id)).release).toEqual(v1.release);
          expect(
            (yield* Capture.readCaptureVersion(db, "p", v1.release!.proposalId))?.content.body,
          ).toBe(content.body);
          expect(yield* db`SELECT version FROM governance_asset ORDER BY version`).toEqual([
            { version: 1 },
            { version: 2 },
          ]);
          const pending = yield* Capture.upsertCaptureDraft(
            db,
            "p",
            {
              kind: "document",
              key: "before-move",
              summary: "Review before directory move",
            },
            { ...content, title: "同一知识项目迁移" },
          );
          const switchDraft = yield* Capture.upsertCaptureDraft(
            db,
            "p",
            {
              kind: "document",
              key: "before-switch",
              summary: "Review before changing knowledge project",
            },
            { ...content, title: "改选知识项目" },
          );
          const movedRoot = path.join(dir, "moved-library");
          yield* fs.rename(vault.rootPath!, movedRoot);
          yield* Vault.configureKnowledgeVault(db, { projectId: "p", path: movedRoot }, "Alice");
          const afterMove = yield* Capture.getCaptureDraft(db, "p", pending.id);
          expect(afterMove.targetStale).toBe(false);
          expect(afterMove.reviewedHash).toBe(pending.reviewedHash);
          expect(
            (yield* Capture.writeCaptureDraft(
              db,
              "p",
              "Alice",
              approve(pending, "publish-after-move"),
            )).writeback,
          ).toBe("written");

          const roleInput = {
            projectId: "p",
            requestId: "test-question",
            routeVersion: 0,
            query: "先核对回执",
            verifyCommit: () => Effect.succeed([]),
          };
          const previousContext = yield* captureKnowledgeContext(db, {
            ...roleInput,
            attemptId: "before-switch",
          });
          expect(previousContext.length).toBeGreaterThan(0);
          const otherRoot = path.join(dir, "other-library");
          const otherFolder = path.join(otherRoot, "项目知识", "Other");
          yield* fs.makeDirectory(otherFolder, { recursive: true });
          yield* fs.writeFileString(
            path.join(otherFolder, "项目说明.md"),
            "---\ncodeagent-project: different-knowledge-project\nname: Project\nrepositories:\n  - remote: https://example.test/capture/repo\n---\n\n# Other project\n",
          );
          yield* Vault.configureKnowledgeVault(db, { projectId: "p", path: otherRoot }, "Alice");
          const [bound] = yield* db<{
            scope: string;
            knowledgeId: string;
          }>`SELECT canonical_scope AS scope,imported_project AS knowledgeId
            FROM knowledge_vault_project WHERE project_id='p'`;
          expect(bound).toEqual({ scope: "p", knowledgeId: "different-knowledge-project" });
          expect((yield* Vault.getKnowledgeVault(db, "p")).available).toEqual([]);
          expect(
            yield* captureKnowledgeContext(db, { ...roleInput, attemptId: "after-switch" }),
          ).toEqual([]);
          expect(
            yield* captureKnowledgeContext(db, { ...roleInput, attemptId: "before-switch" }),
          ).toEqual(previousContext);
          expect(yield* Capture.readCaptureVersion(db, "p", v1.release!.proposalId)).toBeNull();
          const historical = yield* Capture.getCaptureDraft(db, "p", v1.id);
          expect(historical).toMatchObject({
            status: "published",
            release: null,
            base: null,
            previewBody: "",
            targetStale: true,
            writeback: "unavailable",
          });
          expect(JSON.stringify(historical)).not.toContain("缺号时的签收规则");
          expect(JSON.stringify(historical)).not.toContain("先核对回执");
          const historicalSummary = (yield* Capture.listCaptureDrafts(db, {
            projectId: "p",
          })).items.find((item) => item.id === v1.id);
          expect(historicalSummary).toMatchObject({
            status: "published",
            release: null,
            writeback: "unavailable",
            content: { title: "" },
            source: { summary: "" },
          });
          expect(
            (yield* Effect.flip(
              Capture.writeCaptureDraft(db, "p", "Alice", {
                ...approve(historical, "hidden-writeback"),
                action: "retry-writeback",
              }),
            )).reason,
          ).toBe("stale-revision");
          const afterSwitch = yield* Capture.getCaptureDraft(db, "p", switchDraft.id);
          expect(afterSwitch.targetStale).toBe(true);
          expect(afterSwitch.reviewedHash).not.toBe(switchDraft.reviewedHash);
          expect(
            (yield* Effect.flip(
              Capture.writeCaptureDraft(db, "p", "Alice", approve(switchDraft, "stale-project")),
            )).reason,
          ).toBe("stale-revision");
          expect(
            yield* fs.exists(path.join(otherFolder, "验收与运行", "同一知识项目迁移.md")),
          ).toBe(false);
          const retargeted = yield* Capture.writeCaptureDraft(db, "p", "Alice", {
            ...approve(afterSwitch, "select-current-project"),
            action: "target",
            key: null,
            baseVersion: 0,
          });
          expect(
            (yield* Capture.writeCaptureDraft(
              db,
              "p",
              "Alice",
              approve(retargeted, "publish-to-new-project"),
            )).writeback,
          ).toBe("written");
          expect(yield* fs.exists(path.join(otherFolder, "验收与运行", "改选知识项目.md"))).toBe(
            true,
          );
        }).pipe(Effect.provide(Database.layerAt(stateDir))),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "scopes private sources and rechecks target identity before releasing or covering a draft",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* Effect.gen(function* () {
        const db = yield* Database.Database;
        yield* db`INSERT INTO development_project VALUES('a','A'),('b','B')`;
        const source = {
          kind: "chat" as const,
          key: "private-thread/message:0:3",
          privateLocator: "private-thread/private-title",
          summary: "Shared excerpt",
        };
        const draft = yield* Capture.upsertCaptureDraft(db, "a", source, content);
        expect(JSON.stringify(draft)).not.toContain("private-thread");
        expect(yield* Capture.getCapturePrivateLocator(db, "a", draft.id)).toBe(
          source.privateLocator,
        );
        expect(yield* Capture.getCapturePrivateLocator(db, "b", draft.id)).toBeNull();
        const ignored = yield* Capture.writeCaptureDraft(db, "a", "Owner", {
          ...approve(draft, "ignore"),
          action: "ignore",
        });
        expect((yield* Capture.upsertCaptureDraft(db, "a", source, content)).status).toBe(
          "ignored",
        );
        yield* db`INSERT INTO knowledge_vault_project(project_id,canonical_scope) VALUES('a','b')`;
        const restored = yield* Capture.writeCaptureDraft(db, "a", "Owner", {
          ...approve(ignored, "restore"),
          action: "restore",
        });
        expect(restored.targetStale).toBe(true);
        expect((yield* Capture.getCaptureDraft(db, "a", draft.id)).targetStale).toBe(true);
        expect(
          (yield* Effect.flip(
            Capture.writeCaptureDraft(db, "a", "Owner", approve(restored, "unsafe")),
          )).reason,
        ).toBe("stale-revision");
        const rebased = yield* Capture.writeCaptureDraft(db, "a", "Owner", {
          ...approve(restored, "target"),
          action: "target",
          key: null,
          baseVersion: 0,
        });
        const approved = yield* Capture.writeCaptureDraft(
          db,
          "a",
          "Owner",
          approve(rebased, "publish"),
        );
        expect(JSON.stringify(approved.release)).not.toContain("private");
        const another = yield* Capture.upsertCaptureDraft(
          db,
          "a",
          { ...source, key: "another-private-thread" },
          content,
        );
        const covered = yield* Capture.writeCaptureDraft(db, "a", "Owner", {
          ...approve(another, "cover"),
          action: "cover",
          key: draft.key,
          baseVersion: 1,
        });
        expect(covered.release?.proposalId).toBe(approved.release?.proposalId);
        expect(covered.status).toBe("covered");
        expect(yield* db`SELECT version FROM governance_asset`).toEqual([{ version: 1 }]);
      }).pipe(Effect.provide(Database.layerAt(dir)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "pages bounded summaries and directly reopens an older filtered entry without transferring its body",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* Effect.gen(function* () {
        const db = yield* Database.Database;
        yield* db`INSERT INTO development_project VALUES('p','Same name'),('other','Same name')`;
        yield* db`INSERT INTO development_request VALUES('req','p','Ship',1),('separate','p','Test',2)`;
        const largeBody = "A".repeat(30_000);
        const title = "📘".repeat(500);
        let firstId = "";
        const ids: string[] = [];
        for (let i = 0; i < 55; i++) {
          const d = yield* Capture.upsertCaptureDraft(
            db,
            "p",
            {
              kind: "author",
              key: String(i),
              summary: "S".repeat(3000),
              requestId: i === 0 ? "req" : "separate",
              attemptId: i === 0 ? "older" : "recent",
              suggestionIndex: i,
            },
            { ...content, title, body: largeBody },
          );
          if (!i) firstId = d.id;
          ids.push(d.id);
        }
        const first = yield* Capture.listCaptureDrafts(db, { projectId: "p", limit: 50 });
        expect(first.items.length).toBe(50);
        expect(first.nextCursor).not.toBeNull();
        expect(first.items.some((d) => d.id === firstId)).toBe(false);
        expect(JSON.stringify(first.items)).not.toContain(largeBody);
        expect(first.items[0]?.content.title).toHaveLength(360);
        expect(first.items[0]?.source.summary).toHaveLength(180);
        const second = yield* Capture.listCaptureDrafts(db, {
          projectId: "p",
          limit: 50,
          after: first.nextCursor!,
        });
        expect(second.nextCursor).toBeNull();
        expect([...first.items, ...second.items].map((d) => d.id)).toEqual(ids.reverse());
        const filtered = yield* Capture.listCaptureDrafts(db, {
          projectId: "p",
          kind: "author",
          requestId: "req",
          attemptId: "older",
        });
        expect(filtered.items.map((d) => d.id)).toEqual([firstId]);
        expect((yield* Capture.getCaptureDraft(db, "p", firstId)).content.body).toBe(largeBody);
        expect(
          (yield* Capture.listCaptureDrafts(db, { projectId: "other", after: first.nextCursor! }))
            .items,
        ).toEqual([]);
        expect((yield* Effect.flip(Capture.getCaptureDraft(db, "other", firstId))).reason).toBe(
          "stale-revision",
        );
        const original = yield* Capture.getCaptureDraft(db, "p", firstId);
        yield* Capture.writeCaptureDraft(
          db,
          "p",
          "owner",
          edit(original, "incomplete", { ...content, decisionUse: "" }),
        );
        expect(
          (yield* Capture.listCaptureDrafts(db, { projectId: "p", attemptId: "older" })).items[0]
            ?.status,
        ).toBe("incomplete");
      }).pipe(Effect.provide(Database.layerAt(dir)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "finds pending original proposals from the selected project without copying or revealing other requests",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* Effect.gen(function* () {
        const db = yield* Database.Database;
        yield* db`INSERT INTO development_project VALUES('p','Project'),('other','Project')`;
        yield* db`INSERT INTO development_request VALUES('request-p','p','Handle receipts',1),('request-other','other','Other private request',2)`;
        yield* db`INSERT INTO knowledge_vault_project(project_id,canonical_scope) VALUES ('p','p'),('other','p')`;
        for (const [id, requestId, scope, kind] of [
          ["first", "request-p", "p", "knowledge"],
          ["global", "request-p", "", "knowledge"],
          ["foreign", "request-other", "p", "knowledge"],
          ["foreign-global", "request-other", "", "knowledge"],
          ["other-kind", "request-p", "p", "case"],
          ["returned", "request-p", "p", "knowledge"],
          ["published", "request-p", "p", "knowledge"],
        ] as const) {
          const payload = JSON.stringify({
            kind,
            body: "# Rule " + id + "\n\nPrivate detail beyond list",
            source: "test",
          });
          yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,
          decision,version,status,proposed_by,request_id) VALUES(${id},${scope},${id},0,${payload},'hash',
          ${id === "returned" ? "return" : id === "published" ? "approve" : null},${id === "published" ? 1 : null},'active','owner',${requestId})`;
        }
        const first = yield* Capture.listPendingKnowledgeProposals(db, {
          projectId: "p",
          limit: 1,
        });
        expect(first).toEqual({
          items: [
            {
              proposalId: "global",
              requestId: "request-p",
              requirement: "Handle receipts",
              key: "global",
              title: "Rule global",
            },
          ],
          nextCursor: "global",
        });
        const second = yield* Capture.listPendingKnowledgeProposals(db, {
          projectId: "p",
          limit: 1,
          after: first.nextCursor!,
        });
        expect(second.items.map((row) => row.proposalId)).toEqual(["first"]);
        expect(second.nextCursor).toBeNull();
        expect(
          (yield* Capture.listPendingKnowledgeProposals(db, {
            projectId: "other",
            after: first.nextCursor!,
          })).items,
        ).toEqual([]);
        expect(
          (yield* Capture.listPendingKnowledgeProposals(db, { projectId: "other" })).items.map(
            (row) => row.proposalId,
          ),
        ).toEqual(["foreign-global", "foreign"]);
        yield* db`UPDATE governance_asset SET decision='return' WHERE id='global'`;
        expect(
          (yield* Capture.listPendingKnowledgeProposals(db, { projectId: "p" })).items.map(
            (row) => row.proposalId,
          ),
        ).toEqual(["first"]);
        expect((yield* Capture.listCaptureDrafts(db, { projectId: "p" })).items).toEqual([]);
      }).pipe(Effect.provide(Database.layerAt(directory)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("recovers a legacy published origin only when its logical project is unambiguous", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const original = yield* Effect.scoped(
      Effect.gen(function* () {
        const db = yield* Database.Database;
        const drafts: CodeAgentCaptureDraft[] = [];
        for (const projectId of ["stable", "ambiguous"]) {
          yield* db`INSERT INTO development_project VALUES(${projectId},${projectId})`;
          const draft = yield* Capture.upsertCaptureDraft(
            db,
            projectId,
            { kind: "document", key: "legacy", summary: "Legacy rule" },
            content,
          );
          drafts.push(
            yield* Capture.writeCaptureDraft(db, projectId, "owner", approve(draft, projectId)),
          );
          yield* db`INSERT INTO knowledge_vault_identity VALUES(${projectId},'disk',${projectId},${projectId})`;
        }
        yield* db`INSERT INTO knowledge_vault_identity VALUES('second','disk','different','ambiguous')`;
        yield* db`DROP TRIGGER knowledge_asset_origin`;
        yield* db`ALTER TABLE governance_asset DROP COLUMN knowledge_project_id`;
        yield* db`UPDATE knowledge_capture_draft SET target_knowledge_id=NULL`;
        return drafts;
      }).pipe(Effect.provide(Database.layerAt(directory))),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const db = yield* Database.Database;
        const [stable, ambiguous] = original;
        expect((yield* Capture.getCaptureDraft(db, "stable", stable!.id)).release?.proposalId).toBe(
          stable!.release!.proposalId,
        );
        expect(
          yield* Capture.readCaptureVersion(db, "ambiguous", ambiguous!.release!.proposalId),
        ).toBeNull();
        expect((yield* Capture.getCaptureDraft(db, "ambiguous", ambiguous!.id)).writeback).toBe(
          "unavailable",
        );
        expect((yield* Vault.getKnowledgeVault(db, "ambiguous")).available).toEqual([]);
        yield* db`UPDATE knowledge_vault_project SET imported_project='different' WHERE project_id='stable'`;
        expect(
          yield* Capture.readCaptureVersion(db, "stable", stable!.release!.proposalId),
        ).toBeNull();
      }).pipe(Effect.provide(Database.layerAt(directory))),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
