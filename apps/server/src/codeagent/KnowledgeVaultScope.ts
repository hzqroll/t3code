import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const knowledgeProjectScope = Effect.fn("KnowledgeVault.projectScope")(function* (
  db: SqlClient.SqlClient,
  projectId: string,
) {
  const [row] = yield* db<{ scope: string | null }>`
    SELECT canonical_scope AS scope FROM knowledge_vault_project WHERE project_id=${projectId}`;
  return row?.scope ?? projectId;
});
