import {
  CodeAgentCaptureCommand,
  CodeAgentCaptureContent,
  CodeAgentCapturePublicSource,
  CodeAgentKnowledgeContent,
  CodeAgentRequestError,
  capturePreviewBody,
  hasKnowledgeExcerptContent,
  type CodeAgentCaptureDraft,
  type CodeAgentCaptureListQuery,
  type CodeAgentPendingKnowledgeQuery,
  type CodeAgentPendingKnowledgeProposal,
  type CodeAgentCaptureSummary,
  type CodeAgentCaptureVersion,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { conflict } from "./GovernanceBaseline.ts";
import { syncKnowledgeVault } from "./KnowledgeVault.ts";
import { digest } from "./KnowledgeVaultFiles.ts";
import {
  knowledgeProjectBinding,
  knowledgeProjectScope,
  visibleProjectAsset,
} from "./KnowledgeVaultScope.ts";

type Db = SqlClient.SqlClient;
type Draft = CodeAgentCaptureDraft;
type Binding = Effect.Success<ReturnType<typeof knowledgeProjectBinding>>;
type ValidateSource = (
  draft: Draft,
) => Effect.Effect<void, CodeAgentRequestError | SqlError.SqlError>;
export type CodeAgentCaptureSource = CodeAgentCapturePublicSource & {
  readonly key: string;
  readonly targetKey?: string;
  readonly targetVersion?: number;
  readonly privateLocator?: string;
};

const publicSourceJson = Schema.fromJsonString(CodeAgentCapturePublicSource);
const draftContentJson = Schema.fromJsonString(CodeAgentCaptureContent);
const approvedContentJson = Schema.fromJsonString(CodeAgentKnowledgeContent);
const decodeCommand = Schema.decodeEffect(CodeAgentCaptureCommand);
const decodeApproved = Schema.decodeEffect(CodeAgentKnowledgeContent);
const decodeDraftContent = Schema.decodeEffect(CodeAgentCaptureContent);
const decodeSource = Schema.decodeEffect(CodeAgentCapturePublicSource);
const parseSource = Schema.decodeEffect(publicSourceJson);
const parseContent = Schema.decodeEffect(draftContentJson);
const parseApproved = Schema.decodeEffect(approvedContentJson);
const encodeSource = Schema.encodeSync(publicSourceJson);
const encodeContent = Schema.encodeSync(draftContentJson);
const encodeApproved = Schema.encodeSync(approvedContentJson);
const encodeCommand = Schema.encodeSync(Schema.fromJsonString(CodeAgentCaptureCommand));
const asJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const isBusinessError = Schema.is(CodeAgentRequestError);
const protect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.mapError(effect, (error) =>
    isBusinessError(error)
      ? error
      : new CodeAgentRequestError({
          reason: "storage-unavailable",
          message: "The knowledge capture record could not be read or saved.",
        }),
  );

export const ensureCaptureSchema = Effect.fn("KnowledgeCapture.ensureSchema")(function* (db: Db) {
  yield* db`CREATE TABLE IF NOT EXISTS knowledge_capture_draft (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES development_project, source_kind TEXT NOT NULL,
    source_key TEXT NOT NULL, source_json TEXT NOT NULL, private_locator TEXT, request_id TEXT REFERENCES development_request,
    content TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 0,
    target_scope TEXT NOT NULL, target_knowledge_id TEXT, asset_key TEXT NOT NULL, base_version INTEGER NOT NULL, base_id TEXT REFERENCES governance_asset,
    release_id TEXT REFERENCES governance_asset, approved_hash TEXT, approved_revision INTEGER, approved_at INTEGER, written_at INTEGER,
    UNIQUE(project_id,source_kind,source_key)
  )`;
  const columns = yield* db<{ name: string }>`PRAGMA table_info(knowledge_capture_draft)`;
  if (!columns.some((c) => c.name === "target_knowledge_id")) {
    yield* db`ALTER TABLE knowledge_capture_draft ADD COLUMN target_knowledge_id TEXT`;
    yield* db`DROP TRIGGER IF EXISTS knowledge_capture_file_insert`;
    yield* db`DROP TRIGGER IF EXISTS knowledge_capture_file_update`;
  }
  const assetColumns = yield* db<{ name: string }>`PRAGMA table_info(governance_asset)`;
  if (!assetColumns.some((column) => column.name === "knowledge_project_id")) {
    yield* db`ALTER TABLE governance_asset ADD COLUMN knowledge_project_id TEXT`;
    // A legacy scope can have served multiple logical projects. An ambiguous origin stays hidden from current bindings.
    yield* db`UPDATE knowledge_capture_draft AS d SET target_knowledge_id=(
      SELECT CASE COUNT(DISTINCT i.knowledge_id) WHEN 0 THEN d.project_id WHEN 1 THEN MIN(i.knowledge_id) END
      FROM knowledge_vault_identity i WHERE i.project_scope=d.target_scope)
      WHERE d.target_knowledge_id IS NULL AND d.state IN ('published','covered')`;
    yield* db`UPDATE governance_asset AS a SET knowledge_project_id=CASE
      WHEN EXISTS(SELECT 1 FROM knowledge_capture_draft d WHERE d.state='published' AND d.release_id=a.id)
      THEN (SELECT d.target_knowledge_id FROM knowledge_capture_draft d WHERE d.state='published' AND d.release_id=a.id)
      ELSE (SELECT CASE COUNT(DISTINCT i.knowledge_id) WHEN 0 THEN a.project_scope WHEN 1 THEN MIN(i.knowledge_id) END
        FROM knowledge_vault_identity i WHERE i.project_scope=a.project_scope) END
      WHERE a.project_scope<>'' AND json_extract(a.content,'$.kind')='knowledge'`;
    yield* db`DROP TRIGGER IF EXISTS knowledge_capture_file_insert`;
    yield* db`DROP TRIGGER IF EXISTS knowledge_capture_file_update`;
  }
  yield* db`CREATE TRIGGER IF NOT EXISTS knowledge_asset_origin AFTER INSERT ON governance_asset
    WHEN NEW.knowledge_project_id IS NULL AND NEW.project_scope<>'' AND json_extract(NEW.content,'$.kind')='knowledge'
    BEGIN UPDATE governance_asset SET knowledge_project_id=COALESCE(
      (SELECT COALESCE(v.imported_project,r.project_id) FROM development_request r
        LEFT JOIN knowledge_vault_project v ON v.project_id=r.project_id WHERE r.id=NEW.request_id),
      (SELECT imported_project FROM knowledge_vault_project WHERE project_id=NEW.project_scope),NEW.project_scope)
      WHERE id=NEW.id; END`;
  if (!columns.some((c) => c.name === "ready")) {
    yield* db`ALTER TABLE knowledge_capture_draft ADD COLUMN ready INTEGER NOT NULL DEFAULT 0`;
    let cursor = 0;
    while (true) {
      const page = yield* db<{
        seq: number;
        projectId: string;
        id: string;
      }>`SELECT rowid AS seq,project_id AS projectId,id
        FROM knowledge_capture_draft WHERE rowid>${cursor} AND state='open' ORDER BY rowid LIMIT 50`;
      if (!page.length) break;
      for (const row of page) yield* updateReadiness(db, row.projectId, row.id);
      cursor = page[page.length - 1]!.seq;
    }
  }
  yield* db`CREATE INDEX IF NOT EXISTS knowledge_capture_page ON knowledge_capture_draft(project_id)`;
  yield* db`CREATE INDEX IF NOT EXISTS knowledge_capture_source_page ON knowledge_capture_draft(project_id,request_id,source_kind,json_extract(source_json,'$.attemptId'))`;
  yield* db`CREATE INDEX IF NOT EXISTS knowledge_capture_by_request ON knowledge_capture_draft(project_id,request_id,source_kind,id)`;
  yield* db`CREATE INDEX IF NOT EXISTS knowledge_capture_by_project ON knowledge_capture_draft(project_id,id)`;
  yield* db`CREATE UNIQUE INDEX IF NOT EXISTS knowledge_capture_approved_release ON knowledge_capture_draft(release_id) WHERE state='published'`;
  // Vault sync can run on restart or another device, outside the capture command that approved this version.
  const acknowledgeWrite = db`UPDATE knowledge_capture_draft SET written_at=unixepoch()*1000 WHERE written_at IS NULL
    AND state='published' AND target_scope=NEW.project_scope AND asset_key=NEW.asset_key AND base_version=NEW.version-1
    AND project_id IN (SELECT p.project_id FROM knowledge_vault_project p WHERE p.initialized_path=NEW.root
      AND COALESCE(p.imported_project,p.project_id)=target_knowledge_id);`;
  yield* db`CREATE TRIGGER IF NOT EXISTS knowledge_capture_file_insert AFTER INSERT ON knowledge_vault_file
    BEGIN ${acknowledgeWrite} END`;
  yield* db`CREATE TRIGGER IF NOT EXISTS knowledge_capture_file_update AFTER UPDATE OF version ON knowledge_vault_file
    BEGIN ${acknowledgeWrite} END`;
  yield* db`CREATE TABLE IF NOT EXISTS knowledge_capture_command (
    actor TEXT NOT NULL, command_id TEXT NOT NULL, input_hash TEXT NOT NULL,
    draft_id TEXT NOT NULL REFERENCES knowledge_capture_draft, release_id TEXT REFERENCES governance_asset,
    PRIMARY KEY(actor,command_id)
  )`;
});

type Row = {
  id: string;
  projectId: string;
  kind: CodeAgentCapturePublicSource["kind"];
  sourceKey: string;
  sourceJson: string;
  contentJson: string;
  revision: number;
  state: "open" | "ignored" | "covered" | "published";
  targetScope: string;
  targetKnowledgeId: string | null;
  key: string;
  baseVersion: number;
  baseId: string | null;
  releaseId: string | null;
  approvedHash: string | null;
  approvedRevision: number | null;
  writtenAt: number | null;
};
const selectRows = (
  db: Db,
) => db<Row>`SELECT id,project_id AS projectId,source_kind AS kind,source_key AS sourceKey,
  source_json AS sourceJson,content AS contentJson,revision,state,target_scope AS targetScope,target_knowledge_id AS targetKnowledgeId,asset_key AS key,
  base_version AS baseVersion,base_id AS baseId,release_id AS releaseId,
  approved_hash AS approvedHash,approved_revision AS approvedRevision,written_at AS writtenAt FROM knowledge_capture_draft`;
const loadRow = Effect.fnUntraced(function* (db: Db, projectId: string, id: string) {
  const [row] = yield* db<Row>`${selectRows(db)} WHERE project_id=${projectId} AND id=${id}`;
  return row ?? (yield* conflict("This knowledge draft is unavailable in the selected project."));
});
const requireProject = Effect.fnUntraced(function* (db: Db, projectId: string) {
  if (!(yield* db`SELECT 1 FROM development_project WHERE id=${projectId}`).length)
    return yield* conflict("This project is unavailable.");
});
const readVersion = Effect.fnUntraced(function* (db: Db, binding: Binding, proposalId: string) {
  const [row] = yield* db<{
    proposalId: string;
    key: string;
    version: number;
    content: string;
    title: string | null;
    requiredCommit: string | null;
    approvedBy: string | null;
    approvedAt: number | null;
  }>`SELECT a.id AS proposalId,a.asset_key AS key,a.version,a.content,a.required_commit AS requiredCommit,
    a.decided_by AS approvedBy,d.approved_at AS approvedAt,json_extract(d.content,'$.title') AS title
    FROM governance_asset a LEFT JOIN knowledge_capture_draft d ON d.release_id=a.id AND d.state='published'
    WHERE a.id=${proposalId} AND a.project_scope=${binding.scope} AND a.knowledge_project_id=${binding.knowledgeId} AND a.decision='approve' AND a.version IS NOT NULL
      AND a.status='active' AND json_extract(a.content,'$.kind')='knowledge'`;
  if (!row) return null;
  const content = yield* parseApproved(row.content);
  return {
    ...row,
    content,
    title: row.title ?? content.body.split("\n", 1)[0]!.replace(/^#{1,6}\s+/u, ""),
  } satisfies CodeAgentCaptureVersion;
});
export const readCaptureVersion = Effect.fn("KnowledgeCapture.readVersion")(function* (
  db: Db,
  projectId: string,
  proposalId: string,
) {
  yield* requireProject(db, projectId);
  return yield* readVersion(db, yield* knowledgeProjectBinding(db, projectId), proposalId);
}, protect);

const latest = Effect.fnUntraced(function* (db: Db, scope: string, key: string) {
  const [row] = yield* db<{
    id: string;
    version: number;
    kind: string;
    status: string;
  }>`SELECT id,version,json_extract(content,'$.kind') AS kind,status
    FROM governance_asset WHERE project_scope=${scope} AND asset_key=${key} AND version IS NOT NULL ORDER BY version DESC LIMIT 1`;
  return row ?? null;
});

function complete(
  source: CodeAgentCapturePublicSource,
  content: CodeAgentCaptureContent,
  preview: string,
) {
  return Boolean(
    content.title.trim() &&
    content.source.trim() &&
    content.applicability.trim() &&
    content.decisionUse.trim() &&
    preview.trim() &&
    preview.length <= 32768 &&
    (source.kind !== "author" ||
      !content.requiredCommit ||
      content.requiredCommit === source.commit) &&
    (source.kind !== "acceptance" ||
      (source.condition?.trim() && source.actual?.trim() && content.expectedAction?.trim())),
  );
}

function matchesBinding(row: Row, binding: Binding) {
  return row.targetScope === binding.scope && row.targetKnowledgeId === binding.knowledgeId;
}
const projectDraft = Effect.fnUntraced(function* (db: Db, row: Row, binding: Binding) {
  const { scope } = binding;
  const source = yield* parseSource(row.sourceJson);
  const content = yield* parseContent(row.contentJson);
  const sameScope = matchesBinding(row, binding);
  const base = row.baseId && sameScope ? yield* readVersion(db, binding, row.baseId) : null;
  const release =
    row.releaseId && sameScope ? yield* readVersion(db, binding, row.releaseId) : null;
  if ((row.state === "published" || row.state === "covered") && !release) {
    const historical: Draft = {
      id: row.id,
      projectId: row.projectId,
      revision: row.revision,
      status: row.state,
      source: {
        kind: source.kind,
        summary: "",
        ...(source.requestId ? { requestId: source.requestId } : {}),
        ...(source.attemptId ? { attemptId: source.attemptId } : {}),
        ...(source.suggestionIndex !== undefined
          ? { suggestionIndex: source.suggestionIndex }
          : {}),
      },
      content: {
        title: "",
        category: content.category,
        body: "",
        source: "",
        applicability: "",
        decisionUse: "",
      },
      key: row.id,
      reviewedHash: digest(asJson([row.id, row.revision, "unavailable"])),
      baseVersion: 0,
      base: null,
      previewBody: "",
      targetStale: true,
      release: null,
      writeback: "unavailable",
    };
    return historical;
  }
  const current = sameScope ? yield* latest(db, scope, row.key) : null;
  const previewBody = capturePreviewBody(source, content, base);
  const targetStale =
    !sameScope ||
    (row.baseId !== null && !base) ||
    ((row.state === "open" || row.state === "ignored") && (current?.id ?? null) !== row.baseId);
  const reviewedHash = digest(
    asJson([
      row.id,
      row.revision,
      row.targetScope,
      row.targetKnowledgeId,
      binding.scope,
      binding.knowledgeId,
      row.key,
      row.baseId,
      row.baseVersion,
      base ? encodeApproved(base.content) : null,
      base?.requiredCommit ?? null,
      row.kind,
      row.sourceKey,
      row.sourceJson,
      row.contentJson,
      previewBody,
    ]),
  );
  const status =
    row.state === "open"
      ? complete(source, content, previewBody)
        ? "review"
        : "incomplete"
      : row.state;
  let writeback: Draft["writeback"] = "none";
  if (row.state === "published") {
    writeback =
      row.writtenAt !== null
        ? "written"
        : release && current && current.version > release.version
          ? "superseded"
          : "pending";
    if (writeback === "pending" && release && sameScope) {
      const [tracked] =
        yield* db`SELECT 1 FROM knowledge_vault_file f JOIN knowledge_vault_project p
        ON p.project_id=${row.projectId} AND f.root=p.initialized_path
        WHERE f.project_scope=${scope} AND f.asset_key=${row.key} AND f.version=${release.version}`;
      if (tracked) writeback = "written";
    }
  }
  return {
    id: row.id,
    projectId: row.projectId,
    source,
    content,
    revision: row.revision,
    status,
    reviewedHash,
    key: row.key,
    baseVersion: row.baseVersion,
    base,
    previewBody,
    targetStale,
    release,
    writeback,
  } satisfies Draft;
});

type Summary = CodeAgentCaptureSummary;
type SummaryRow = {
  id: string;
  projectId: string;
  revision: number;
  status: Summary["status"];
  writeback: Summary["writeback"];
  title: string;
  category: Summary["content"]["category"];
  kind: Summary["source"]["kind"];
  condition: string | null;
  expectedAction: string | null;
  summary: string;
  requestId: string | null;
  attemptId: string | null;
  commitId: string | null;
  suggestionIndex: number | null;
  proposalId: string | null;
  version: number | null;
};
export const listCaptureDrafts = Effect.fn("KnowledgeCapture.list")(function* (
  db: Db,
  input: CodeAgentCaptureListQuery,
) {
  yield* requireProject(db, input.projectId);
  const { scope, knowledgeId } = yield* knowledgeProjectBinding(db, input.projectId);
  const limit = Math.max(1, Math.min(input.limit ?? 20, 50));
  const rows = yield* db<SummaryRow>`SELECT d.id,d.project_id AS projectId,d.revision,
    CASE WHEN d.state='open' THEN CASE WHEN d.ready THEN 'review' ELSE 'incomplete' END ELSE d.state END AS status,
    CASE WHEN d.state IN ('published','covered') AND a.id IS NULL THEN 'unavailable'
      WHEN d.state<>'published' THEN 'none'
      WHEN d.written_at IS NOT NULL THEN 'written'
      WHEN a.id IS NOT NULL AND EXISTS(SELECT 1 FROM governance_asset n WHERE n.project_scope=a.project_scope
        AND n.asset_key=a.asset_key AND n.version>a.version) THEN 'superseded' ELSE 'pending' END AS writeback,
    substr(json_extract(d.content,'$.title'),1,180) AS title,json_extract(d.content,'$.category') AS category,
    CASE WHEN d.state='open' AND d.ready AND d.source_kind='acceptance' THEN json_extract(d.source_json,'$.condition') END AS condition,
    CASE WHEN d.state='open' AND d.ready AND d.source_kind='acceptance' THEN json_extract(d.content,'$.expectedAction') END AS expectedAction,
    d.source_kind AS kind,substr(json_extract(d.source_json,'$.summary'),1,180) AS summary,d.request_id AS requestId,
    json_extract(d.source_json,'$.attemptId') AS attemptId,json_extract(d.source_json,'$.commit') AS commitId,
    json_extract(d.source_json,'$.suggestionIndex') AS suggestionIndex,a.id AS proposalId,a.version
    FROM knowledge_capture_draft d LEFT JOIN governance_asset a ON a.id=d.release_id AND a.project_scope=${scope}
      AND a.status='active' AND a.decision='approve' AND d.target_knowledge_id=${knowledgeId} AND ${visibleProjectAsset(db, input.projectId)}
    WHERE d.project_id=${input.projectId}
    ${input.requestId ? db`AND d.request_id=${input.requestId}` : db``}
    ${input.kind ? db`AND d.source_kind=${input.kind}` : db``}
    ${input.attemptId ? db`AND json_extract(d.source_json,'$.attemptId')=${input.attemptId}` : db``}
    ${input.after ? db`AND d.rowid<(SELECT rowid FROM knowledge_capture_draft WHERE id=${input.after} AND project_id=${input.projectId})` : db``}
    ORDER BY d.rowid DESC LIMIT ${limit + 1}`;
  const items = rows.slice(0, limit).map(
    (row) =>
      ({
        id: row.id,
        projectId: row.projectId,
        revision: row.revision,
        status:
          row.status === "review" &&
          row.kind === "acceptance" &&
          (!hasKnowledgeExcerptContent(row.condition ?? "") ||
            !hasKnowledgeExcerptContent(row.expectedAction ?? ""))
            ? "incomplete"
            : row.status,
        writeback: row.writeback,
        content: {
          title: row.writeback === "unavailable" ? "" : row.title,
          category: row.category,
        },
        source: {
          kind: row.kind,
          summary: row.writeback === "unavailable" ? "" : row.summary,
          ...(row.requestId !== null ? { requestId: row.requestId } : {}),
          ...(row.attemptId !== null ? { attemptId: row.attemptId } : {}),
          ...(row.commitId !== null && row.writeback !== "unavailable"
            ? { commit: row.commitId }
            : {}),
          ...(row.suggestionIndex !== null ? { suggestionIndex: row.suggestionIndex } : {}),
        },
        release:
          row.proposalId !== null && row.version !== null
            ? { proposalId: row.proposalId, version: row.version }
            : null,
      }) satisfies Summary,
  );
  return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.id : null };
}, protect);
export const listPendingKnowledgeProposals = Effect.fn("KnowledgeCapture.pendingGovernance")(
  function* (db: Db, input: CodeAgentPendingKnowledgeQuery) {
    yield* requireProject(db, input.projectId);
    const scope = yield* knowledgeProjectScope(db, input.projectId);
    const limit = Math.max(1, Math.min(input.limit ?? 10, 50));
    const rows =
      yield* db<CodeAgentPendingKnowledgeProposal>`SELECT a.id AS proposalId,r.id AS requestId,
    substr(r.requirement,1,180) AS requirement,a.asset_key AS key,substr(json_extract(a.content,'$.body'),1,180) AS title
    FROM development_request r JOIN governance_asset a ON a.request_id=r.id
    WHERE r.project_id=${input.projectId} AND a.project_scope IN ('',${scope}) AND a.status='active'
      AND ${visibleProjectAsset(db, input.projectId)} AND a.decision IS NULL AND a.version IS NULL AND json_extract(a.content,'$.kind')='knowledge'
      ${
        input.after
          ? db`AND a.rowid<(SELECT g.rowid FROM governance_asset g JOIN development_request p ON p.id=g.request_id
        WHERE g.id=${input.after} AND p.project_id=${input.projectId})`
          : db``
      }
    ORDER BY a.rowid DESC LIMIT ${limit + 1}`;
    const items = rows.slice(0, limit).map((row) => ({
      ...row,
      title: row.title
        .trim()
        .split("\n", 1)[0]!
        .replace(/^#{1,6}\s+/u, ""),
    }));
    return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.proposalId : null };
  },
  protect,
);
const getCaptureDraftForSource = Effect.fn("KnowledgeCapture.getForSource")(function* (
  db: Db,
  projectId: string,
  kind: CodeAgentCapturePublicSource["kind"],
  key: string,
) {
  const [row] =
    yield* db<Row>`${selectRows(db)} WHERE project_id=${projectId} AND source_kind=${kind} AND source_key=${key}`;
  return row ? yield* projectDraft(db, row, yield* knowledgeProjectBinding(db, projectId)) : null;
}, protect);
export const getCaptureDraft = Effect.fn("KnowledgeCapture.get")(function* (
  db: Db,
  projectId: string,
  id: string,
) {
  return yield* projectDraft(
    db,
    yield* loadRow(db, projectId, id),
    yield* knowledgeProjectBinding(db, projectId),
  );
}, protect);
const updateReadiness = Effect.fnUntraced(function* (db: Db, projectId: string, id: string) {
  const draft = yield* getCaptureDraft(db, projectId, id);
  if (draft.status === "review" || draft.status === "incomplete")
    yield* db`UPDATE knowledge_capture_draft SET ready=${draft.status === "review" ? 1 : 0} WHERE id=${id}`;
  return draft;
});
export const readCaptureCommand = Effect.fn("KnowledgeCapture.readCommand")(function* (
  db: Db,
  projectId: string,
  actor: string,
  commandId: string,
) {
  const [record] = yield* db<{ id: string }>`SELECT d.id FROM knowledge_capture_command c
    JOIN knowledge_capture_draft d ON d.id=c.draft_id WHERE c.actor=${actor} AND c.command_id=${commandId}
    AND d.project_id=${projectId} AND c.release_id IS NOT NULL`;
  return record ? yield* getCaptureDraft(db, projectId, record.id) : null;
}, protect);
export const getCapturePrivateLocator = Effect.fn("KnowledgeCapture.privateLocator")(function* (
  db: Db,
  projectId: string,
  draftId: string,
) {
  const [row] = yield* db<{
    locator: string | null;
  }>`SELECT private_locator AS locator FROM knowledge_capture_draft
    WHERE project_id=${projectId} AND id=${draftId} AND source_kind='chat'`;
  return row?.locator ?? null;
}, protect);

export const upsertCaptureDraft = Effect.fn("KnowledgeCapture.fromSource")(function* (
  db: Db,
  projectId: string,
  source: CodeAgentCaptureSource,
  content: CodeAgentCaptureContent,
) {
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const existing = yield* getCaptureDraftForSource(db, projectId, source.kind, source.key);
      if (existing) return existing;
      yield* requireProject(db, projectId);
      if (
        source.requestId &&
        !(yield* db`SELECT 1 FROM development_request WHERE id=${source.requestId} AND project_id=${projectId}`)
          .length
      )
        return yield* conflict("The source request belongs to a different project.");
      const publicSource = yield* decodeSource(source);
      const fields = yield* decodeDraftContent(content);
      const id = digest(asJson([projectId, source.kind, source.key]));
      const binding = yield* knowledgeProjectBinding(db, projectId);
      const { scope } = binding;
      const key = source.targetKey ?? id;
      const newest = yield* latest(db, scope, key);
      const baseVersion = source.targetVersion ?? newest?.version ?? 0;
      const [base] =
        baseVersion > 0
          ? yield* db<{ id: string }>`SELECT id FROM governance_asset
      WHERE project_scope=${scope} AND asset_key=${key} AND version=${baseVersion} AND status='active' AND json_extract(content,'$.kind')='knowledge'`
          : [];
      if (baseVersion > 0 && (!base || !(yield* readVersion(db, binding, base.id))))
        return yield* conflict("The referenced knowledge version is unavailable in this project.");
      yield* db`INSERT INTO knowledge_capture_draft(id,project_id,source_kind,source_key,source_json,private_locator,request_id,content,
      revision,state,target_scope,target_knowledge_id,asset_key,base_version,base_id) VALUES(${id},${projectId},${source.kind},${source.key},
      ${encodeSource(publicSource)},${source.privateLocator ?? null},${source.requestId ?? null},${encodeContent(fields)},
      1,'open',${scope},${binding.knowledgeId},${key},${baseVersion},${base?.id ?? null})`;
      return yield* updateReadiness(db, projectId, id);
    }),
  );
}, protect);

const selectTarget = Effect.fnUntraced(function* (
  db: Db,
  binding: Binding,
  key: string,
  expected: number,
) {
  const current = yield* latest(db, binding.scope, key);
  if (
    (current?.version ?? 0) !== expected ||
    (current &&
      (current.kind !== "knowledge" ||
        current.status !== "active" ||
        !(yield* readVersion(db, binding, current.id))))
  )
    return yield* conflict("Reopen the current project knowledge version before selecting it.");
  return current;
});
const apply = Effect.fnUntraced(function* (
  db: Db,
  actor: string,
  row: Row,
  binding: Binding,
  command: CodeAgentCaptureCommand,
  validateSource?: ValidateSource,
) {
  const { scope } = binding;
  if (
    command.action === "approve" &&
    row.state === "published" &&
    matchesBinding(row, binding) &&
    command.confirm &&
    row.approvedHash === command.reviewedHash &&
    row.approvedRevision === command.expectedRevision
  )
    return row.releaseId;
  if (command.expectedRevision !== row.revision)
    return yield* conflict("This draft changed. Reload its current revision before continuing.");
  if (command.action === "retry-writeback") {
    if (
      row.state !== "published" ||
      !row.releaseId ||
      !matchesBinding(row, binding) ||
      !(yield* readVersion(db, binding, row.releaseId))
    )
      return yield* conflict("Select a published version in its original knowledge project.");
    return row.releaseId;
  }
  if (row.state === "published" || row.state === "covered")
    return yield* new CodeAgentRequestError({
      reason: "already-decided",
      message: "This draft already has a recorded outcome.",
    });
  if (command.action === "restore") {
    if (row.state !== "ignored")
      return yield* conflict("Only an ignored suggestion can be restored.");
    if (validateSource) yield* validateSource(yield* projectDraft(db, row, binding));
    yield* db`UPDATE knowledge_capture_draft SET state='open',revision=revision+1 WHERE id=${row.id}`;
    return null;
  }
  if (row.state !== "open") return yield* conflict("Restore this suggestion before editing it.");
  switch (command.action) {
    case "edit": {
      const encoded = encodeContent(command.content);
      if (row.contentJson !== encoded)
        yield* db`UPDATE knowledge_capture_draft SET content=${encoded},revision=revision+1 WHERE id=${row.id}`;
      return null;
    }
    case "ignore": {
      yield* db`UPDATE knowledge_capture_draft SET state='ignored',revision=revision+1 WHERE id=${row.id}`;
      return null;
    }
    case "target":
    case "cover": {
      const key = command.key ?? row.id;
      const base = yield* selectTarget(db, binding, key, command.baseVersion);
      if (command.action === "cover") {
        if (!matchesBinding(row, binding))
          return yield* conflict(
            "The knowledge project changed. Select its target before marking this finding covered.",
          );
        if (!base) return yield* conflict("Choose an approved version that covers this finding.");
        yield* db`UPDATE knowledge_capture_draft SET state='covered',target_scope=${scope},target_knowledge_id=${binding.knowledgeId},asset_key=${key},
          base_id=${base.id},base_version=${base.version},release_id=${base.id},revision=revision+1 WHERE id=${row.id}`;
        return base.id;
      }
      if (command.baseVersion === 0 && key !== row.id)
        return yield* conflict("Use a new card or select an existing approved version.");
      yield* db`UPDATE knowledge_capture_draft SET target_scope=${scope},target_knowledge_id=${binding.knowledgeId},asset_key=${key},
        base_id=${base?.id ?? null},base_version=${base?.version ?? 0},revision=revision+1 WHERE id=${row.id}`;
      return null;
    }
    case "approve": {
      const draft = yield* projectDraft(db, row, binding);
      if (draft.targetStale)
        return yield* conflict(
          "The knowledge scope or baseline changed. Select the latest version and review the draft.",
        );
      if (
        !command.confirm ||
        command.reviewedHash !== draft.reviewedHash ||
        draft.status !== "review"
      )
        return yield* conflict(
          "Complete and confirm the exact knowledge revision shown in review.",
        );
      if (validateSource) yield* validateSource(draft);
      const validated = yield* decodeApproved({
        kind: "knowledge",
        body: draft.previewBody,
        source: draft.content.source.trim(),
        capture: {
          category: draft.content.category,
          applicability: draft.content.applicability.trim(),
          decisionUse: draft.content.decisionUse.trim(),
          ...(draft.content.reviewWhen?.trim()
            ? { reviewWhen: draft.content.reviewWhen.trim() }
            : {}),
        },
      });
      const approved = encodeApproved(validated);
      const commit = draft.content.requiredCommit ?? null;
      const id = "capture-" + row.id;
      const hash = digest(asJson([scope, row.key, row.baseVersion, approved, commit]));
      yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,required_commit,
        decision,version,status,proposed_by,decided_by,request_id,knowledge_project_id)
        VALUES(${id},${scope},${row.key},${row.baseVersion},${approved},${hash},${commit},
          'approve',${row.baseVersion + 1},'active','capture',${actor},${draft.source.requestId ?? null},${binding.knowledgeId})`;
      yield* db`UPDATE knowledge_capture_draft SET state='published',release_id=${id},approved_at=${yield* Clock.currentTimeMillis},
        approved_hash=${draft.reviewedHash},approved_revision=revision,revision=revision+1 WHERE id=${row.id}`;
      return id;
    }
  }
});

export const writeCaptureDraft = Effect.fn("KnowledgeCapture.write")(function* (
  db: Db,
  projectId: string,
  actor: string,
  input: CodeAgentCaptureCommand,
  validateSource?: ValidateSource,
) {
  const command = yield* decodeCommand(input).pipe(
    Effect.mapError(() => conflict("The knowledge capture command is invalid.")),
  );
  if (projectId !== command.projectId)
    return yield* conflict("The draft belongs to another project.");
  const inputHash = digest(encodeCommand(command));
  yield* db.withTransaction(
    Effect.gen(function* () {
      const [previous] = yield* db<{
        inputHash: string;
      }>`SELECT input_hash AS inputHash FROM knowledge_capture_command
      WHERE actor=${actor} AND command_id=${command.commandId}`;
      if (previous) {
        if (previous.inputHash !== inputHash)
          return yield* new CodeAgentRequestError({
            reason: "command-conflict",
            message: "This command ID was already used with different knowledge input.",
          });
        return;
      }
      const row = yield* loadRow(db, projectId, command.draftId);
      const binding = yield* knowledgeProjectBinding(db, projectId);
      const releaseId = yield* apply(db, actor, row, binding, command, validateSource);
      if (command.action === "edit" || command.action === "target" || command.action === "restore")
        yield* updateReadiness(db, projectId, row.id);
      yield* db`INSERT INTO knowledge_capture_command(actor,command_id,input_hash,draft_id,release_id)
      VALUES(${actor},${command.commandId},${inputHash},${row.id},${releaseId})`;
    }),
  );
  const result = yield* getCaptureDraft(db, projectId, command.draftId);
  if (
    (command.action === "approve" || command.action === "retry-writeback") &&
    result.release &&
    !result.targetStale &&
    result.writeback === "pending"
  ) {
    yield* syncKnowledgeVault(db, projectId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("An approved capture is waiting for Markdown writeback.", {
          projectId,
          draftId: result.id,
          reason: error.reason,
        }),
      ),
    );
    return yield* getCaptureDraft(db, projectId, result.id);
  }
  return result;
}, protect);
