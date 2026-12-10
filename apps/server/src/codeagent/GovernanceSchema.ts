import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const ensureGovernanceSchema = Effect.fn("Governance.ensureSchema")(function* (
  db: SqlClient.SqlClient,
) {
  const columns = yield* db<{ name: string; notnull: number }>`PRAGMA table_info(governance_asset)`;
  const migrate = columns.some((column) => column.name === "request_id" && column.notnull === 1);
  if (migrate) {
    // Keep existing snapshot and evidence foreign keys valid during the table rebuild.
    yield* db`CREATE TEMP TABLE vault_old_use AS SELECT * FROM governance_use`;
    yield* db`CREATE TEMP TABLE vault_old_entry AS SELECT * FROM governance_snapshot_entry`;
    yield* db`CREATE TEMP TABLE vault_old_comparison AS SELECT * FROM governance_comparison`;
    yield* db`CREATE TEMP TABLE vault_old_asset AS SELECT * FROM governance_asset`;
    yield* db`DROP TABLE governance_use`;
    yield* db`DROP TABLE governance_snapshot_entry`;
    yield* db`DROP TABLE governance_comparison`;
    yield* db`DROP TABLE governance_asset`;
  }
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
    proposed_by TEXT NOT NULL, decided_by TEXT, request_id TEXT REFERENCES development_request,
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
  if (migrate) {
    yield* db`INSERT INTO governance_asset SELECT * FROM vault_old_asset`;
    yield* db`INSERT INTO governance_snapshot_entry SELECT * FROM vault_old_entry`;
    yield* db`INSERT INTO governance_comparison SELECT * FROM vault_old_comparison`;
    yield* db`INSERT INTO governance_use SELECT * FROM vault_old_use`;
    yield* db`DROP TABLE vault_old_use`;
    yield* db`DROP TABLE vault_old_entry`;
    yield* db`DROP TABLE vault_old_comparison`;
    yield* db`DROP TABLE vault_old_asset`;
  }
  yield* db`CREATE TABLE IF NOT EXISTS knowledge_vault_project (
    project_id TEXT PRIMARY KEY REFERENCES development_project,
    configured_path TEXT, default_folder TEXT, initialized_path TEXT, initialized_identity TEXT,
    imported_project TEXT, binding_confirmed INTEGER NOT NULL DEFAULT 0, canonical_scope TEXT, state_json TEXT
  )`;
  const vaultColumns = yield* db<{ name: string }>`PRAGMA table_info(knowledge_vault_project)`;
  if (!vaultColumns.some((column) => column.name === "canonical_scope"))
    yield* db`ALTER TABLE knowledge_vault_project ADD COLUMN canonical_scope TEXT`;
  if (!vaultColumns.some((column) => column.name === "initialized_identity"))
    yield* db`ALTER TABLE knowledge_vault_project ADD COLUMN initialized_identity TEXT`;
  if (!vaultColumns.some((column) => column.name === "binding_confirmed"))
    yield* db`ALTER TABLE knowledge_vault_project ADD COLUMN binding_confirmed INTEGER NOT NULL DEFAULT 0`;
  yield* db`CREATE TABLE IF NOT EXISTS knowledge_vault_repository (
    repository_id TEXT PRIMARY KEY REFERENCES development_repository,
    folder TEXT NOT NULL, remote TEXT, version INTEGER NOT NULL
  )`;
  const repositoryColumns = yield* db<{
    name: string;
  }>`PRAGMA table_info(knowledge_vault_repository)`;
  // The first registration is version 1. Revalidate legacy bindings before using them.
  if (!repositoryColumns.some((column) => column.name === "version"))
    yield* db`ALTER TABLE knowledge_vault_repository ADD COLUMN version INTEGER NOT NULL DEFAULT 0`;
  yield* db`CREATE TABLE IF NOT EXISTS knowledge_vault_file (
    root TEXT NOT NULL, project_scope TEXT NOT NULL, asset_key TEXT NOT NULL,
    path TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(root,project_scope,asset_key)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS knowledge_vault_identity (
    root TEXT NOT NULL, root_identity TEXT NOT NULL, knowledge_id TEXT NOT NULL,
    project_scope TEXT NOT NULL REFERENCES development_project,
    PRIMARY KEY(root,root_identity,knowledge_id)
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS knowledge_vault_identity_remote (
    root TEXT NOT NULL, root_identity TEXT NOT NULL, knowledge_id TEXT NOT NULL, remote TEXT NOT NULL,
    PRIMARY KEY(root,root_identity,knowledge_id,remote),
    FOREIGN KEY(root,root_identity,knowledge_id) REFERENCES knowledge_vault_identity
  )`;
  yield* db`CREATE TABLE IF NOT EXISTS knowledge_vault_decision (
    project_id TEXT NOT NULL REFERENCES development_project,
    revision_id TEXT NOT NULL, content_hash TEXT NOT NULL, decision TEXT NOT NULL,
    owner TEXT NOT NULL, decided_at INTEGER NOT NULL,
    PRIMARY KEY(project_id,revision_id)
  )`;
});
