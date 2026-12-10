import {
  hasKnowledgeExcerptContent,
  CommandId,
  CodeAgentRequestError,
  type CodeAgentValidationReceipt,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { digest as fingerprint } from "./KnowledgeVaultFiles.ts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { upsertCaptureDraft, writeCaptureDraft } from "./KnowledgeCapture.ts";

type Db = SqlClient.SqlClient;
type DocumentRef = {
  readonly requestId: string;
  readonly routeVersion: number;
  readonly stage: "requirement" | "design";
  readonly revision: number;
  readonly bodyHash: string;
};
const stale = (message: string) => new CodeAgentRequestError({ reason: "stale-revision", message });
const asJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
export const documentParent = (version: number) => asJson(["document", version]);
export const documentRecord = (stage: DocumentRef["stage"], revision: number) =>
  asJson([stage, revision]);
export const acceptanceParent = (id: string) => asJson(["acceptance", id]);

export const ensureKnowledgeEvidenceSchema = Effect.fn("KnowledgeEvidence.ensureSchema")(function* (
  db: Db,
) {
  yield* db`CREATE TABLE IF NOT EXISTS knowledge_capture_evidence (
    request_id TEXT NOT NULL REFERENCES development_request,
    parent TEXT NOT NULL, record TEXT NOT NULL, draft_id TEXT NOT NULL,
    PRIMARY KEY(request_id,parent,record,draft_id)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS acceptance_capture_command (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES development_request,
    input_hash TEXT NOT NULL, session_id TEXT NOT NULL
  )`;
});

export const evidenceLinks = (db: Db, requestId: string, parent: string) =>
  db<{
    record: string;
    draftId: string;
  }>`SELECT record, draft_id AS draftId FROM knowledge_capture_evidence
    WHERE request_id=${requestId} AND parent=${parent} ORDER BY rowid`;

const link = (db: Db, request: string, parent: string, record: string, draft: string) =>
  db`INSERT INTO knowledge_capture_evidence(request_id,parent,record,draft_id)
     VALUES(${request},${parent},${record},${draft}) ON CONFLICT DO NOTHING`;

export const captureDocumentExcerpt = Effect.fn("KnowledgeEvidence.document")(function* (
  db: Db,
  projectId: string,
  ref: DocumentRef,
  excerpt: { readonly start: number; readonly end: number },
) {
  const [doc] = yield* db<{ body: string }>`SELECT d.body FROM governance_document d
    JOIN development_request r ON r.id=d.request_id
    WHERE r.project_id=${projectId} AND d.request_id=${ref.requestId} AND d.route_version=${ref.routeVersion}
    AND d.stage=${ref.stage} AND d.revision=${ref.revision} AND d.body_hash=${ref.bodyHash} AND d.decision='approve'`;
  if (!doc || fingerprint(doc.body) !== ref.bodyHash)
    return yield* stale("Select the approved document revision again.");
  const { start: from, end: to } = excerpt;
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to <= from ||
    to > doc.body.length ||
    to - from > 2000
  )
    return yield* stale("Choose up to 2,000 characters from the approved document.");
  const raw = doc.body.slice(from, to);
  const selected = raw.trim();
  if (!hasKnowledgeExcerptContent(selected))
    return yield* stale("Choose a conclusion containing a letter, number, or symbol.");
  const start = from + raw.indexOf(selected);
  const end = start + selected.length;
  const parent = documentParent(ref.routeVersion);
  const record = documentRecord(ref.stage, ref.revision);
  // Earlier clients could submit padded ranges. Reuse their draft without changing its review hash.
  const earliestStart = doc.body.slice(0, start).trimEnd().length;
  const latestEnd = doc.body.length - doc.body.slice(end).trimStart().length;
  if (earliestStart < start || end < latestEnd) {
    const [linked] = yield* db`SELECT 1 FROM knowledge_capture_evidence e
      JOIN knowledge_capture_draft d ON d.id=e.draft_id
      WHERE e.request_id=${ref.requestId} AND e.parent=${parent} AND e.record=${record}
        AND d.project_id=${projectId} AND d.source_kind='document'
        AND json_extract(d.private_locator,'$.bodyHash')=${ref.bodyHash}
        AND json_extract(d.private_locator,'$.start') BETWEEN ${earliestStart} AND ${start}
        AND json_extract(d.private_locator,'$.end') BETWEEN ${end} AND ${latestEnd} LIMIT 1`;
    if (linked) return;
  }
  const summary = `${ref.requestId} · ${ref.stage} · route ${ref.routeVersion} · r${ref.revision}`;
  const key = fingerprint(
    asJson([ref.requestId, ref.routeVersion, ref.stage, ref.revision, ref.bodyHash, start, end]),
  );
  const draft = yield* upsertCaptureDraft(
    db,
    projectId,
    {
      kind: "document",
      key,
      summary,
      requestId: ref.requestId,
      privateLocator: asJson({
        stage: ref.stage,
        revision: ref.revision,
        bodyHash: ref.bodyHash,
        start,
        end,
      }),
    },
    {
      title: selected
        .split(/\r\n?|\n/u)
        .find(hasKnowledgeExcerptContent)!
        .trim()
        .slice(0, 120),
      body: selected,
      source: summary,
      category: ref.stage === "requirement" ? "business-rule" : "design-decision",
      applicability: "",
      decisionUse: "",
    },
  );
  yield* link(db, ref.requestId, parent, record, draft.id);
});

export const captureAcceptanceFinding = Effect.fn("KnowledgeEvidence.receipt")(function* (
  db: Db,
  projectId: string,
  baselineId: string,
  roundId: string,
  reportHash: string,
  receipt: CodeAgentValidationReceipt,
  receiptJson: string,
  finding: { readonly condition: string; readonly expectedAction?: string },
  actor: string,
  commandId: CommandId,
) {
  const condition = finding.condition.trim();
  if (!hasKnowledgeExcerptContent(condition))
    return yield* stale(
      "Describe the input that produced this receipt using a letter, number, or symbol.",
    );
  const expected = finding.expectedAction?.trim();
  if (finding.expectedAction !== undefined && !hasKnowledgeExcerptContent(expected ?? ""))
    return yield* stale(
      "Describe the expected action using a letter, number, or symbol, or leave it empty.",
    );
  const observed = receipt.after
    ? asJson({ text: receipt.after.text, disabled: receipt.after.disabled })
    : receipt.script
      ? asJson({
          buildExit: receipt.script.buildExit,
          testExit: receipt.script.testExit,
          responseStatus: receipt.script.responseStatus,
        })
      : "";
  const actual = [receipt.status, receipt.reason, observed].filter(Boolean).join(" · ");
  const summary = `${receipt.requestId} · ${baselineId} · ${roundId} · ${receipt.id}`;
  const key = fingerprint(
    asJson([
      receipt.requestId,
      baselineId,
      roundId,
      receipt.id,
      fingerprint(receiptJson),
      condition,
    ]),
  );
  const draft = yield* upsertCaptureDraft(
    db,
    projectId,
    {
      kind: "acceptance",
      key,
      requestId: receipt.requestId,
      summary,
      condition,
      actual,
      privateLocator: asJson({
        baselineId,
        roundId,
        reportHash,
        receiptId: receipt.id,
        receiptHash: fingerprint(receiptJson),
      }),
    },
    {
      title: condition.slice(0, 120),
      body: "",
      source: summary,
      category: "acceptance-rule",
      applicability: condition,
      decisionUse: "",
      ...(expected ? { expectedAction: expected } : {}),
    },
  );
  if (expected && draft.content.expectedAction?.trim() !== expected) {
    if (draft.targetStale)
      return yield* stale(
        "The knowledge project or target version changed. Open the draft linked to this receipt and select its current target.",
      );
    if (
      draft.status !== "incomplete" ||
      draft.revision !== 1 ||
      draft.content.expectedAction?.trim()
    )
      return yield* stale(
        "This finding already has a reviewed or edited draft. Open the existing draft linked to this receipt to review the expected action.",
      );
    yield* writeCaptureDraft(db, projectId, actor, {
      projectId,
      draftId: draft.id,
      action: "edit",
      expectedRevision: draft.revision,
      commandId: CommandId.make(fingerprint(asJson(["acceptance-finding", commandId, draft.id]))),
      content: { ...draft.content, expectedAction: expected },
    });
  }
  yield* link(db, receipt.requestId, acceptanceParent(baselineId), receipt.id, draft.id);
});

export const acceptanceCaptureCommand = Effect.fn("KnowledgeEvidence.acceptanceCommand")(function* (
  db: Db,
  id: string,
  requestId: string,
  sessionId: string,
  input: string | null,
  save: boolean,
) {
  const [prior] = yield* db<{
    requestId: string;
    sessionId: string;
    hash: string;
  }>`SELECT request_id AS requestId,
    session_id AS sessionId,input_hash AS hash FROM acceptance_capture_command WHERE id=${id}`;
  const hash = input === null ? null : fingerprint(input);
  if (
    prior &&
    (prior.requestId !== requestId || prior.sessionId !== sessionId || prior.hash !== hash)
  )
    return yield* new CodeAgentRequestError({
      reason: "command-conflict",
      message: "This acceptance command already has a different finding.",
    });
  if (!prior && hash && save)
    yield* db`INSERT INTO acceptance_capture_command VALUES(${id},${requestId},${hash},${sessionId})`;
  return !!prior;
});
