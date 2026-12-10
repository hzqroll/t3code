import * as Schema from "effect/Schema";
import { CodeAgentRequestError, CodeAgentValidationCriterion } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { knowledgeProjectScope, visibleProjectAsset } from "./KnowledgeVaultScope.ts";

type Db = SqlClient.SqlClient;

export const visibleGovernanceAssets = (db: Db, projectId: string, knowledgeScope: string) => db`
  (a.project_scope='' OR a.project_scope=CASE WHEN json_extract(a.content,'$.kind')='knowledge'
    THEN ${knowledgeScope} ELSE ${projectId} END) AND ${visibleProjectAsset(db, projectId)}`;

export const conflict = (message: string) =>
  new CodeAgentRequestError({ reason: "stale-revision", message });

export const approvedFullBrief = Effect.fn("Governance.approvedFullBrief")(function* (
  db: Db,
  requestId: string,
  version: number,
) {
  const rows = yield* db<{
    stage: string;
    body: string;
    revision: number;
    parent: number | null;
    decision: string | null;
  }>`SELECT stage,body,revision,parent_requirement AS parent,decision FROM governance_document
    WHERE request_id=${requestId} AND route_version=${version} ORDER BY revision DESC`;
  const requirement = rows.find((row) => row.stage === "requirement");
  const design = rows.find((row) => row.stage === "design");
  if (
    requirement?.decision !== "approve" ||
    design?.decision !== "approve" ||
    design.parent !== requirement.revision
  )
    return yield* conflict(
      "Approve the current requirement and its technical design before starting the author.",
    );
  return [
    "Approved requirement (revision " + requirement.revision + ")",
    requirement.body,
    "Approved technical design (revision " + design.revision + ")",
    design.body,
  ].join("\n\n");
});

export const captureAssetSnapshot = Effect.fn("Governance.captureSnapshot")(function* (
  db: Db,
  requestId: string,
  routeVersion: number,
  projectId: string,
  generation: number,
  owner: string,
  note: string,
) {
  const scope = yield* knowledgeProjectScope(db, projectId);
  yield* db`INSERT INTO governance_snapshot VALUES(${requestId},${routeVersion},${generation},${note},${owner})`;
  yield* db`INSERT INTO governance_snapshot_entry
    SELECT ${requestId},${routeVersion},${generation},a.id FROM governance_asset a WHERE
    ${visibleGovernanceAssets(db, projectId, scope)} AND a.version=(SELECT MAX(b.version) FROM governance_asset b
    WHERE b.project_scope=a.project_scope AND b.asset_key=a.asset_key)`;
});

export const minimumGovernanceRounds = Effect.fn("Governance.minimumRounds")(function* (
  db: Db,
  requestId: string,
  routeVersion: number,
) {
  const [row] = yield* db<{
    rounds: number | null;
  }>`SELECT MAX(json_extract(a.content,'$.rounds')) AS rounds
    FROM governance_snapshot_entry e JOIN governance_asset a ON a.id=e.proposal_id
    WHERE e.request_id=${requestId} AND e.route_version=${routeVersion} AND a.status='active'
    AND json_extract(a.content,'$.kind')='policy' AND e.generation=(
      SELECT MAX(generation) FROM governance_snapshot WHERE request_id=e.request_id AND route_version=e.route_version)`;
  return row?.rounds ?? 2;
});

export const readGovernanceBaseline = Effect.fn("Governance.readBaseline")(function* (
  db: Db,
  requestId: string,
  routeVersion: number,
) {
  const [latest] = yield* db<{
    generation: number | null;
  }>`SELECT MAX(generation) AS generation FROM governance_snapshot WHERE request_id=${requestId} AND route_version=${routeVersion}`;
  const generation = latest?.generation ?? 0;
  const entries = yield* db<{
    scope: string;
    key: string;
    version: number;
    contentHash: string;
    status: string;
    invalidatedByQuarantine: number;
  }>`SELECT a.project_scope AS scope,a.asset_key AS key,a.version,a.content_hash AS contentHash,a.status,
    EXISTS(SELECT 1 FROM governance_asset b WHERE b.project_scope=a.project_scope AND b.asset_key=a.asset_key AND b.status='quarantined' AND b.version>=a.version) AS invalidatedByQuarantine
    FROM governance_snapshot_entry e JOIN governance_asset a ON a.id=e.proposal_id
    WHERE e.request_id=${requestId} AND e.route_version=${routeVersion} AND e.generation=${generation} ORDER BY a.project_scope,a.asset_key`;
  const documents = yield* db<{
    stage: string;
    revision: number;
    bodyHash: string;
    decision: string | null;
  }>`SELECT d.stage,d.revision,d.body_hash AS bodyHash,d.decision FROM governance_document d
    WHERE d.request_id=${requestId} AND d.route_version=${routeVersion} AND d.revision=(SELECT MAX(v.revision) FROM governance_document v
    WHERE v.request_id=d.request_id AND v.route_version=d.route_version AND v.stage=d.stage) ORDER BY d.stage`;
  const questions = yield* db<{
    id: string;
    stage: string;
    revision: number;
    question: string;
    answer: string | null;
  }>`SELECT q.id,q.stage,q.revision,q.question,q.answer FROM governance_question q
    WHERE q.request_id=${requestId} AND q.route_version=${routeVersion} AND q.revision=(SELECT MAX(v.revision) FROM governance_document v
    WHERE v.request_id=q.request_id AND v.route_version=q.route_version AND v.stage=q.stage) ORDER BY q.id`;
  const uses = yield* db<{
    proposalId: string;
    candidateSha: string;
    citation: string;
    receiptId: string | null;
  }>`SELECT proposal_id AS proposalId,candidate_sha AS candidateSha,citation,receipt_id AS receiptId FROM governance_use WHERE
    request_id=${requestId} AND route_version=${routeVersion} AND generation=${generation} ORDER BY proposal_id,candidate_sha,citation`;
  return { generation, entries, documents, questions, uses };
});

const decodeCriterion = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeAgentValidationCriterion),
);
export const selectedGovernanceCases = Effect.fn("Governance.selectedCases")(function* (
  db: Db,
  requestId: string,
  routeVersion: number,
  candidateSha: string,
) {
  const rows = yield* db<{
    scope: "global" | "project";
    key: string;
    version: number;
    criterion: string;
    invalidated: number;
  }>`SELECT DISTINCT CASE a.project_scope WHEN '' THEN 'global' ELSE 'project' END AS scope,
      a.asset_key AS key,a.version,json_extract(a.content,'$.criterion') AS criterion,
      EXISTS(SELECT 1 FROM governance_asset q WHERE q.project_scope=a.project_scope AND q.asset_key=a.asset_key
        AND q.status='quarantined' AND q.version>=a.version) AS invalidated
      FROM governance_snapshot_entry e JOIN governance_asset a ON a.id=e.proposal_id
      JOIN governance_use u ON u.proposal_id=e.proposal_id AND u.request_id=e.request_id AND u.route_version=e.route_version AND u.generation=e.generation
      WHERE e.request_id=${requestId} AND e.route_version=${routeVersion} AND u.candidate_sha=${candidateSha}
        AND u.receipt_id IS NOT NULL AND json_extract(a.content,'$.kind')='case'
        AND e.generation=(SELECT MAX(generation) FROM governance_snapshot WHERE request_id=e.request_id AND route_version=e.route_version)
      ORDER BY scope,key`;
  return yield* Effect.forEach(rows, (r) =>
    decodeCriterion(r.criterion).pipe(
      Effect.map((criterion) => ({
        scope: r.scope,
        key: r.key,
        version: r.version,
        criterion,
        invalidatedByQuarantine: r.invalidated !== 0,
      })),
    ),
  );
});
