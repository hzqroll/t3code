import * as Schema from "effect/Schema";
import { CommandId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CodeAgentKnowledgeContent } from "./codeAgentGovernance.ts";

const id = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const commit = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));
const scope = Schema.Literals(["global", "project"]);
export const CodeAgentKnowledgePath = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));

export const CodeAgentKnowledgeQuery = Schema.Struct({ projectId: id });
export type CodeAgentKnowledgeQuery = typeof CodeAgentKnowledgeQuery.Type;

const command = { ...CodeAgentKnowledgeQuery.fields, commandId: CommandId };
export const CodeAgentKnowledgeCommand = Schema.Union([
  Schema.Struct({
    ...command,
    action: Schema.Literal("configure"),
    path: Schema.NullOr(CodeAgentKnowledgePath),
  }),
  Schema.Struct({ ...command, action: Schema.Literal("sync") }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("decide-revision"),
    revisionId: id,
    contentHash: hash,
    decision: Schema.Literals(["approve", "return"]),
  }),
  Schema.Struct({ ...command, action: Schema.Literal("bind-project"), knowledgeProjectId: id }),
]);
export type CodeAgentKnowledgeCommand = typeof CodeAgentKnowledgeCommand.Type;

const content = { content: CodeAgentKnowledgeContent, requiredCommit: Schema.NullOr(commit) };
const approved = Schema.Struct({ ...content, version: PositiveInt });

export const CodeAgentKnowledgeRevision = Schema.Struct({
  ...content,
  id,
  key: id,
  scope,
  path: CodeAgentKnowledgePath,
  kind: Schema.Literals(["new", "revision", "conflict"]),
  baseVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  contentHash: hash,
  approved: Schema.NullOr(approved),
});
export type CodeAgentKnowledgeRevision = typeof CodeAgentKnowledgeRevision.Type;

export const CodeAgentKnowledgeState = Schema.Struct({
  configuredPath: Schema.NullOr(CodeAgentKnowledgePath),
  rootPath: Schema.NullOr(CodeAgentKnowledgePath),
  status: Schema.Literals([
    "waiting-for-project-directory",
    "ready",
    "unavailable",
    "pending-sync",
  ]),
  detail: Schema.NullOr(Schema.String),
  lastSyncedAt: Schema.NullOr(Schema.Int),
  bindingCandidates: Schema.Array(
    Schema.Struct({ projectId: id, name: Schema.String, path: CodeAgentKnowledgePath }),
  ),
  revisions: Schema.Array(CodeAgentKnowledgeRevision),
  available: Schema.Array(
    Schema.Struct({
      ...approved.fields,
      title: Schema.optionalKey(Schema.String),
      key: id,
      scope,
      path: Schema.NullOr(CodeAgentKnowledgePath),
    }),
  ),
});
export type CodeAgentKnowledgeState = typeof CodeAgentKnowledgeState.Type;

export const CodeAgentKnowledgeProjects = Schema.Array(Schema.Struct({ id, name: Schema.String }));

export const CodeAgentKnowledgePublished = CodeAgentKnowledgeState.mapFields(
  ({ rootPath, status, available }) => ({ rootPath, status, available }),
);
export type CodeAgentKnowledgePublished = typeof CodeAgentKnowledgePublished.Type;
