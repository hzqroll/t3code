import { digest } from "./KnowledgeVaultFiles.ts";
import {
  CodeAgentRequestError,
  type CodeAgentChatCapture,
  type CodeAgentChatSource,
  type MessageId,
  type CodeAgentChatReceipt,
  type CodeAgentChatReceiptQuery,
  type CodeAgentKnowledgeCategory,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { upsertCaptureDraft } from "./KnowledgeCapture.ts";

type Db = SqlClient.SqlClient;
const asJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
export const chatMessageHash = (updated: string, text: string) => digest(asJson([updated, text]));
const unavailable = (message: string) =>
  new CodeAgentRequestError({ reason: "command-conflict", message });
export const ensureChatCaptureSchema = Effect.fn("KnowledgeChat.ensureSchema")(function* (db: Db) {
  yield* db`CREATE TABLE IF NOT EXISTS knowledge_chat_capture (
    draft_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES development_project,
    thread_id TEXT NOT NULL, message_id TEXT NOT NULL, source_hash TEXT NOT NULL,
    start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, creator TEXT NOT NULL
  )`;
  yield* db`CREATE INDEX IF NOT EXISTS knowledge_chat_capture_source ON knowledge_chat_capture(thread_id,message_id,source_hash)`;
});

const messageFor = Effect.fn("KnowledgeChat.messageFor")(function* (
  host: Db,
  ref: CodeAgentChatSource,
) {
  const [message] = yield* host<{ text: string; updated: string; workspace: string | null }>`
    SELECT json_extract(m.payload_json,'$.text') AS text,m.updated_at AS updated,p.workspace_root AS workspace
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_threads t ON m.thread_id=t.thread_id AND t.deleted_at IS NULL
    LEFT JOIN projection_projects p ON p.project_id=t.project_id AND p.deleted_at IS NULL
    WHERE m.thread_id=${ref.threadId} AND m.message_id=${ref.messageId} AND m.streaming=0
      AND m.role IN ('user','assistant') AND coalesce(json_extract(m.payload_json,'$.workflowScript'),0)=0`;
  if (typeof message?.text !== "string" || !message.text.trim())
    return yield* unavailable("This source message is unavailable.");
  const hash = chatMessageHash(message.updated, message.text);
  return { ...message, hash };
});

export const selectChatSource = Effect.fn("KnowledgeChat.select")(function* (
  db: Db,
  host: Db,
  ref: CodeAgentChatSource,
) {
  const message = yield* messageFor(host, ref);
  const start = ref.start ?? 0;
  if (start >= message.text.length)
    return yield* unavailable("Reopen this message to select a current excerpt.");
  const projects = yield* db<{
    id: string;
    name: string;
  }>`SELECT id,name FROM development_project ORDER BY name,id`;
  const matches = yield* db<{
    id: string;
  }>`SELECT DISTINCT project_id AS id FROM development_repository WHERE folder=${message.workspace}`;
  const captures = yield* db<{ draftId: string; projectId: string; start: number; end: number }>`
    SELECT draft_id AS draftId,project_id AS projectId,start_offset AS start,end_offset AS end
    FROM knowledge_chat_capture WHERE thread_id=${ref.threadId} AND message_id=${ref.messageId} AND source_hash=${message.hash} ORDER BY rowid`;
  return {
    text: message.text.slice(start, start + 4000),
    start,
    length: message.text.length,
    sourceHash: message.hash,
    suggestedProjectId: matches.length === 1 ? matches[0]!.id : null,
    projects,
    captures,
  };
});

export const captureChatSelection = Effect.fn("KnowledgeChat.capture")(function* (
  db: Db,
  host: Db,
  actor: string,
  input: CodeAgentChatCapture,
) {
  const message = yield* messageFor(host, input);
  const end = input.start + input.excerpt.length;
  if (message.hash !== input.sourceHash || message.text.slice(input.start, end) !== input.excerpt)
    return yield* unavailable(
      "The source changed. Reopen the message and select the excerpt again.",
    );
  const identity = asJson([input.threadId, input.messageId, message.hash, input.start, end]);
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const draft = yield* upsertCaptureDraft(
        db,
        input.projectId,
        {
          kind: "chat",
          key: digest(identity),
          summary: input.publicSource,
          privateLocator: identity,
        },
        {
          title: input.excerpt.split(/\r?\n/, 1)[0]!.slice(0, 100),
          body: input.excerpt,
          source: input.publicSource,
          category: "business-rule",
          applicability: "",
          decisionUse: "",
        },
      );
      yield* db`INSERT INTO knowledge_chat_capture VALUES(${draft.id},${input.projectId},${input.threadId},${input.messageId},${message.hash},${input.start},${end},${actor}) ON CONFLICT(draft_id) DO NOTHING`;
      return draft;
    }),
  );
});

export const validateChatOrigin = Effect.fn("KnowledgeChat.validateOrigin")(function* (
  db: Db,
  host: Db,
  projectId: string,
  draftId: string,
) {
  const [source] = yield* db<{
    threadId: CodeAgentChatSource["threadId"];
    messageId: CodeAgentChatSource["messageId"];
    hash: string;
  }>`
    SELECT thread_id AS threadId,message_id AS messageId,source_hash AS hash FROM knowledge_chat_capture WHERE project_id=${projectId} AND draft_id=${draftId}`;
  if (!source) return yield* unavailable("This source message is unavailable.");
  if ((yield* messageFor(host, source)).hash !== source.hash)
    return yield* unavailable(
      "The original message changed. Select the updated excerpt to capture this knowledge.",
    );
});

export const readOwnChatExcerpt = Effect.fn("KnowledgeChat.readOwnExcerpt")(function* (
  db: Db,
  host: Db,
  actor: string,
  projectId: string,
  draftId: string,
) {
  const [row] = yield* db<{
    threadId: CodeAgentChatSource["threadId"];
    messageId: CodeAgentChatSource["messageId"];
    hash: string;
    start: number;
    end: number;
  }>`
    SELECT thread_id AS threadId,message_id AS messageId,source_hash AS hash,start_offset AS start,end_offset AS end
    FROM knowledge_chat_capture WHERE creator=${actor} AND project_id=${projectId} AND draft_id=${draftId}`;
  if (!row) return null;
  const message = yield* messageFor(host, row);
  return message.hash === row.hash ? message.text.slice(row.start, row.end) : null;
});

export const readChatReceipts = Effect.fn("KnowledgeChat.receipts")(function* (
  db: Db,
  host: Db,
  input: CodeAgentChatReceiptQuery,
  access: { drafts: boolean; published: boolean },
) {
  const available = yield* host<{ messageId: MessageId }>`SELECT m.message_id AS messageId
    FROM orchestration_v2_projection_messages m JOIN orchestration_v2_projection_threads t
      ON m.thread_id=t.thread_id AND t.deleted_at IS NULL
    WHERE m.thread_id=${input.threadId} AND m.message_id IN ${host.in(input.messageIds)}
      AND m.streaming=0 AND m.role IN ('user','assistant') AND coalesce(json_extract(m.payload_json,'$.workflowScript'),0)=0`;
  if (!available.length) return [];
  const rows = yield* db<{
    messageId: MessageId;
    projectId: string;
    projectName: string;
    category: CodeAgentKnowledgeCategory;
    draftId: string;
    state: "open" | "ignored" | "covered" | "published";
    proposalId: string | null;
    version: number | null;
  }>`SELECT c.message_id AS messageId,c.project_id AS projectId,p.name AS projectName,d.id AS draftId,d.state,
    coalesce(json_extract(a.content,'$.capture.category'),json_extract(d.content,'$.category')) AS category,a.id AS proposalId,a.version
    FROM knowledge_chat_capture c JOIN development_project p ON p.id=c.project_id
    JOIN knowledge_capture_draft d ON d.id=c.draft_id AND d.project_id=c.project_id
    LEFT JOIN knowledge_vault_project v ON v.project_id=p.id
    LEFT JOIN governance_asset a ON d.state='published' AND a.id=d.release_id
      AND a.project_scope=coalesce(v.canonical_scope,p.id) AND d.target_knowledge_id=coalesce(v.imported_project,p.id) AND a.knowledge_project_id=d.target_knowledge_id
      AND a.status='active' AND a.decision='approve' AND a.version IS NOT NULL AND json_extract(a.content,'$.kind')='knowledge'
    WHERE c.thread_id=${input.threadId} AND c.message_id IN ${db.in(available.map((m) => m.messageId))}
      AND ((d.state<>'published' AND ${access.drafts ? 1 : 0}=1) OR (a.id IS NOT NULL AND ${access.published ? 1 : 0}=1))
    ORDER BY c.rowid`;
  const result: CodeAgentChatReceipt[] = [];
  for (const row of rows) {
    const project = {
      messageId: row.messageId,
      projectId: row.projectId,
      projectName: row.projectName,
      category: row.category,
    };
    if (row.state === "published") {
      if (row.proposalId && row.version)
        result.push({
          ...project,
          kind: "published",
          proposalId: row.proposalId,
          version: row.version,
        });
    } else result.push({ ...project, kind: "draft", draftId: row.draftId, state: row.state });
  }
  return result;
});
