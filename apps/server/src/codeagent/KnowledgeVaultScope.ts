import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const knowledgeProjectBinding = Effect.fn("KnowledgeVault.projectBinding")(function* (
  db: SqlClient.SqlClient,
  projectId: string,
) {
  const [row] = yield* db<{ scope: string | null; knowledgeId: string | null }>`
    SELECT canonical_scope AS scope, imported_project AS knowledgeId FROM knowledge_vault_project WHERE project_id=${projectId}`;
  return { scope: row?.scope ?? projectId, knowledgeId: row?.knowledgeId ?? projectId };
});
export const knowledgeProjectScope = Effect.fn("KnowledgeVault.projectScope")(function* (
  db: SqlClient.SqlClient,
  projectId: string,
) {
  return (yield* knowledgeProjectBinding(db, projectId)).scope;
});

// Historical role snapshots keep their pinned releases. New selections use the active logical project.
export const visibleProjectAsset = (db: SqlClient.SqlClient, projectId: string) => db`(
  a.project_scope='' OR json_extract(a.content,'$.kind')<>'knowledge' OR a.knowledge_project_id=COALESCE(
    (SELECT imported_project FROM knowledge_vault_project WHERE project_id=${projectId}),${projectId}))`;
