import { ensureChatCaptureSchema } from "./KnowledgeChat.ts";
import { ensureKnowledgeEvidenceSchema } from "./KnowledgeCaptureEvidence.ts";
import { ensureCaptureSchema } from "./KnowledgeCapture.ts";
import { ensureGovernanceSchema } from "./GovernanceSchema.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

export class Database extends Context.Service<Database, SqlClient.SqlClient>()(
  "t3/codeagent/Database",
) {}

const open = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 5000`;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`CREATE TABLE IF NOT EXISTS owner_session_grant (
      session_id TEXT PRIMARY KEY, subject TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope = 'global'),
      expires_at INTEGER NOT NULL, revoked_at INTEGER
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS owner_pairing (
      digest TEXT PRIMARY KEY, issuer TEXT REFERENCES owner_session_grant(session_id),
      expires_at INTEGER NOT NULL
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS artifact_revision (
      revision INTEGER PRIMARY KEY, body_hash TEXT NOT NULL, body TEXT NOT NULL, expires_at INTEGER NOT NULL
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS approval_decision (
      revision INTEGER PRIMARY KEY REFERENCES artifact_revision, command_id TEXT NOT NULL UNIQUE,
      decision TEXT NOT NULL CHECK(decision IN ('approve','return')), note TEXT NOT NULL, decided_at INTEGER NOT NULL,
      subject TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES owner_session_grant
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS stage_attempt (
        attempt_id TEXT PRIMARY KEY, revision INTEGER NOT NULL REFERENCES artifact_revision, body_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('author','reviewer')), generation INTEGER NOT NULL CHECK(generation > 0),
        project TEXT NOT NULL, instance_id TEXT NOT NULL, model TEXT NOT NULL, policy_id TEXT NOT NULL,
        host_run_id TEXT UNIQUE, thread_id TEXT UNIQUE, UNIQUE(revision,role,generation)
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS stage_outbox (
        attempt_id TEXT PRIMARY KEY REFERENCES stage_attempt, created_at INTEGER NOT NULL
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS browser_target (
        attempt_id TEXT PRIMARY KEY REFERENCES stage_attempt, tab_id TEXT NOT NULL, url TEXT NOT NULL, connection TEXT NOT NULL
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS browser_action (
        receipt TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES stage_attempt, tab_id TEXT NOT NULL,
        url TEXT NOT NULL, connection TEXT NOT NULL, clicked_at INTEGER NOT NULL
      )`;
      yield* sql`CREATE INDEX IF NOT EXISTS browser_action_attempt ON browser_action(attempt_id,clicked_at)`;
      yield* sql`CREATE TABLE IF NOT EXISTS browser_evidence (
        receipt TEXT PRIMARY KEY REFERENCES browser_action, captured_at INTEGER NOT NULL, sha256 TEXT NOT NULL,
        width INTEGER NOT NULL,height INTEGER NOT NULL,png BLOB NOT NULL
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS review_command (
      command_id TEXT PRIMARY KEY, digest TEXT NOT NULL, revision INTEGER NOT NULL REFERENCES artifact_revision
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS development_project (
      id TEXT PRIMARY KEY, name TEXT NOT NULL
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS development_repository (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES development_project, version INTEGER NOT NULL,
      name TEXT NOT NULL, folder TEXT NOT NULL, base_branch TEXT NOT NULL
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS development_request (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES development_project,
      requirement TEXT NOT NULL, created_at INTEGER NOT NULL
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS development_route (
      request_id TEXT NOT NULL REFERENCES development_request, version INTEGER NOT NULL,
      route TEXT NOT NULL CHECK(route IN ('simple','full')), repository_id TEXT REFERENCES development_repository,
      note TEXT NOT NULL, decided_at INTEGER NOT NULL, subject TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES owner_session_grant, PRIMARY KEY(request_id,version)
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS development_dependency (
        request_id TEXT NOT NULL, route_version INTEGER NOT NULL, preview TEXT NOT NULL, fingerprint TEXT NOT NULL,
        PRIMARY KEY(request_id,route_version), FOREIGN KEY(request_id,route_version) REFERENCES development_route(request_id,version)
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS development_attempt (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES development_request,
      kind TEXT NOT NULL CHECK(kind IN ('plan','author')), route_version INTEGER NOT NULL,
      profile_id TEXT NOT NULL, instance_id TEXT NOT NULL, model TEXT NOT NULL, policy_id TEXT NOT NULL,
      repository_snapshot TEXT, result TEXT, host_run_id TEXT UNIQUE, thread_id TEXT UNIQUE,
      UNIQUE(request_id,kind,route_version)
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS development_command (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, result_id TEXT NOT NULL
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS acceptance_dependency (
        baseline_id TEXT PRIMARY KEY REFERENCES acceptance_baseline(id),fingerprint TEXT NOT NULL
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS acceptance_baseline (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES development_request,
        attempt_id TEXT NOT NULL REFERENCES development_attempt, plan_json TEXT NOT NULL,
        deployment_hash TEXT, repository TEXT, governance_hash TEXT NOT NULL, owner_subject TEXT NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL
      )`;
      yield* sql`CREATE INDEX IF NOT EXISTS acceptance_by_request ON acceptance_baseline(request_id)`;
      yield* sql`CREATE TABLE IF NOT EXISTS acceptance_round (
        id TEXT PRIMARY KEY, baseline_id TEXT NOT NULL REFERENCES acceptance_baseline,
        number INTEGER NOT NULL, nonce TEXT NOT NULL UNIQUE, UNIQUE(baseline_id,number)
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS acceptance_decision (
        id TEXT PRIMARY KEY, baseline_id TEXT NOT NULL UNIQUE REFERENCES acceptance_baseline,
        report_hash TEXT NOT NULL, decision TEXT NOT NULL, note TEXT NOT NULL,
        at INTEGER NOT NULL, subject TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES owner_session_grant
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS development_check (
      command_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES development_attempt,
      round INTEGER NOT NULL CHECK(round > 0), payload TEXT NOT NULL, boot TEXT NOT NULL, receipt_json TEXT, png BLOB,
      UNIQUE(attempt_id,round)
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS knowledge_command (id TEXT PRIMARY KEY, payload TEXT NOT NULL)`;
      yield* sql`CREATE TABLE IF NOT EXISTS knowledge_role_context (
        attempt_id TEXT PRIMARY KEY, entries TEXT NOT NULL, citations TEXT
      )`;
      yield* sql`CREATE TABLE IF NOT EXISTS route_review_attempt (
        attempt_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, route_version INTEGER NOT NULL,
        candidate_sha TEXT NOT NULL, profile_id TEXT NOT NULL, project TEXT NOT NULL,
        instance_id TEXT NOT NULL, model TEXT NOT NULL, policy_id TEXT NOT NULL,
        host_run_id TEXT UNIQUE, thread_id TEXT UNIQUE, result TEXT,
        FOREIGN KEY(request_id,route_version) REFERENCES development_route(request_id,version)
      )`;
      yield* sql`CREATE INDEX IF NOT EXISTS route_review_by_route ON route_review_attempt(request_id,route_version)`;
      yield* ensureGovernanceSchema(sql);
      yield* ensureCaptureSchema(sql);
      yield* sql`CREATE TABLE IF NOT EXISTS knowledge_capture_assist (
        id TEXT PRIMARY KEY, draft_id TEXT NOT NULL REFERENCES knowledge_capture_draft,
        project_id TEXT NOT NULL REFERENCES development_project, scope TEXT NOT NULL, reviewed_hash TEXT NOT NULL,
        refs TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, advice TEXT, attempt INTEGER NOT NULL,
        started_at INTEGER NOT NULL
      )`;
      yield* sql`CREATE INDEX IF NOT EXISTS knowledge_capture_assist_by_draft ON knowledge_capture_assist(project_id,draft_id,scope,started_at)`;
      yield* ensureChatCaptureSchema(sql);
      yield* ensureKnowledgeEvidenceSchema(sql);
    }),
  );
  return sql;
});

export const layerAt = (stateDir: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = path.join(stateDir, "codeagent");
      yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
      return Layer.effect(Database, open).pipe(
        Layer.provide(
          NodeSqliteClient.layer({
            filename: path.join(dir, "workbench.sqlite"),
            writerWorker: true,
            spanAttributes: { "db.name": "codeagent" },
          }),
        ),
      );
    }),
  );

export const layer = Layer.unwrap(
  Effect.map(ServerConfig.ServerConfig, (config) => layerAt(config.stateDir)),
);
