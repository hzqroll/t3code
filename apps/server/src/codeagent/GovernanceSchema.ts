import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const ensureGovernanceSchema = Effect.fn("Governance.ensureSchema")(function* (
  db: SqlClient.SqlClient,
) {
  yield* db`CREATE TABLE IF NOT EXISTS governance_document (
    request_id TEXT NOT NULL, route_version INTEGER NOT NULL, stage TEXT NOT NULL, revision INTEGER NOT NULL,
    parent_requirement INTEGER, body TEXT NOT NULL, body_hash TEXT NOT NULL, decision TEXT, note TEXT, owner TEXT,
    PRIMARY KEY(request_id,route_version,stage,revision),
    FOREIGN KEY(request_id,route_version) REFERENCES development_route(request_id,version)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS governance_question (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL, route_version INTEGER NOT NULL, stage TEXT NOT NULL, revision INTEGER NOT NULL,
    normalized TEXT NOT NULL, question TEXT NOT NULL, answer TEXT, owner TEXT,
    UNIQUE(request_id,route_version,stage,revision,normalized),
    FOREIGN KEY(request_id,route_version,stage,revision) REFERENCES governance_document(request_id,route_version,stage,revision)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS governance_asset (
    id TEXT PRIMARY KEY, project_scope TEXT NOT NULL, asset_key TEXT NOT NULL, base_version INTEGER NOT NULL, content TEXT NOT NULL,
    content_hash TEXT NOT NULL, required_commit TEXT, decision TEXT, note TEXT, version INTEGER, status TEXT NOT NULL,
    proposed_by TEXT NOT NULL, decided_by TEXT, request_id TEXT NOT NULL REFERENCES development_request,
    UNIQUE(project_scope,asset_key,version)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS governance_snapshot (
    request_id TEXT NOT NULL, route_version INTEGER NOT NULL, generation INTEGER NOT NULL, note TEXT NOT NULL, owner TEXT NOT NULL,
    PRIMARY KEY(request_id,route_version,generation),
    FOREIGN KEY(request_id,route_version) REFERENCES development_route(request_id,version)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS governance_snapshot_entry (
    request_id TEXT NOT NULL, route_version INTEGER NOT NULL, generation INTEGER NOT NULL, proposal_id TEXT NOT NULL REFERENCES governance_asset,
    PRIMARY KEY(request_id,route_version,generation,proposal_id),
    FOREIGN KEY(request_id,route_version,generation) REFERENCES governance_snapshot(request_id,route_version,generation)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS governance_use (
    request_id TEXT NOT NULL, route_version INTEGER NOT NULL, generation INTEGER NOT NULL, proposal_id TEXT NOT NULL,
    candidate_sha TEXT NOT NULL, citation TEXT NOT NULL, receipt_id TEXT,
    PRIMARY KEY(request_id,route_version,generation,proposal_id,candidate_sha,citation),
    FOREIGN KEY(request_id,route_version,generation,proposal_id) REFERENCES governance_snapshot_entry(request_id,route_version,generation,proposal_id)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS governance_comparison (
    proposal_id TEXT NOT NULL REFERENCES governance_asset, receipt_id TEXT NOT NULL REFERENCES development_check(command_id),
    expected INTEGER NOT NULL, rationale TEXT NOT NULL, old_ready INTEGER NOT NULL, new_ready INTEGER NOT NULL, streak INTEGER NOT NULL,
    PRIMARY KEY(proposal_id,receipt_id)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS governance_audit (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL, route_version INTEGER NOT NULL,
    action TEXT NOT NULL, subject TEXT NOT NULL, session_id TEXT NOT NULL, happened_at INTEGER NOT NULL,
    FOREIGN KEY(request_id,route_version) REFERENCES development_route(request_id,version)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS governance_command (
    id TEXT PRIMARY KEY, input_hash TEXT NOT NULL
  )`;
});
