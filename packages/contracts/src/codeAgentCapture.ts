import * as Schema from "effect/Schema";
import { CommandId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  CodeAgentKnowledgeCategoriesByScope,
  CodeAgentKnowledgeContent,
  hasKnowledgeExcerptContent,
} from "./codeAgentGovernance.ts";

const id = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const field = Schema.String.check(Schema.isMaxLength(2000));
const body = Schema.String.check(Schema.isMaxLength(32_768));
const sha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const nonNegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const CodeAgentCaptureContent = Schema.Struct({
  title: field,
  body,
  source: body,
  category: Schema.Literals(CodeAgentKnowledgeCategoriesByScope.project),
  applicability: field,
  decisionUse: field,
  reviewWhen: Schema.optionalKey(field),
  expectedAction: Schema.optionalKey(field),
  requiredCommit: Schema.optionalKey(Schema.NullOr(sha)),
});
export type CodeAgentCaptureContent = typeof CodeAgentCaptureContent.Type;

export const CodeAgentCapturePublicSource = Schema.Struct({
  kind: Schema.Literals(["author", "document", "acceptance", "chat"]),
  summary: body,
  requestId: Schema.optionalKey(id),
  commit: Schema.optionalKey(sha),
  attemptId: Schema.optionalKey(id),
  suggestionIndex: Schema.optionalKey(nonNegative),
  condition: Schema.optionalKey(body),
  actual: Schema.optionalKey(body),
});
export type CodeAgentCapturePublicSource = typeof CodeAgentCapturePublicSource.Type;

export const CodeAgentCaptureVersion = Schema.Struct({
  proposalId: id,
  key: id,
  version: PositiveInt,
  title: Schema.String,
  content: CodeAgentKnowledgeContent,
  requiredCommit: Schema.NullOr(sha),
  approvedBy: Schema.NullOr(Schema.String),
  approvedAt: Schema.NullOr(nonNegative),
});
export type CodeAgentCaptureVersion = typeof CodeAgentCaptureVersion.Type;

export const CodeAgentCaptureDraft = Schema.Struct({
  id,
  projectId: id,
  source: CodeAgentCapturePublicSource,
  content: CodeAgentCaptureContent,
  revision: PositiveInt,
  status: Schema.Literals(["review", "incomplete", "ignored", "covered", "published"]),
  reviewedHash: hash,
  key: id,
  baseVersion: nonNegative,
  base: Schema.NullOr(CodeAgentCaptureVersion),
  targetStale: Schema.Boolean,
  previewBody: Schema.String,
  release: Schema.NullOr(CodeAgentCaptureVersion),
  writeback: Schema.Literals(["none", "pending", "written", "superseded", "unavailable"]),
});
export type CodeAgentCaptureDraft = typeof CodeAgentCaptureDraft.Type;

export const CodeAgentCaptureListQuery = Schema.Struct({
  projectId: id,
  after: Schema.optionalKey(id),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  requestId: Schema.optionalKey(id),
  attemptId: Schema.optionalKey(id),
  kind: Schema.optionalKey(CodeAgentCapturePublicSource.fields.kind),
});
export type CodeAgentCaptureListQuery = typeof CodeAgentCaptureListQuery.Type;

const preview = Schema.String.check(Schema.isMaxLength(360));
export const CodeAgentCaptureSummary = Schema.Struct({
  id,
  projectId: id,
  revision: PositiveInt,
  status: CodeAgentCaptureDraft.fields.status,
  writeback: CodeAgentCaptureDraft.fields.writeback,
  content: Schema.Struct({ title: preview, category: CodeAgentCaptureContent.fields.category }),
  source: Schema.Struct({
    kind: CodeAgentCapturePublicSource.fields.kind,
    summary: preview,
    requestId: Schema.optionalKey(id),
    attemptId: Schema.optionalKey(id),
    commit: Schema.optionalKey(sha),
    suggestionIndex: Schema.optionalKey(nonNegative),
  }),
  release: Schema.NullOr(Schema.Struct({ proposalId: id, version: PositiveInt })),
});
export type CodeAgentCaptureSummary = typeof CodeAgentCaptureSummary.Type;
export const CodeAgentCapturePage = Schema.Struct({
  items: Schema.Array(CodeAgentCaptureSummary),
  nextCursor: Schema.NullOr(id),
});
export type CodeAgentCapturePage = typeof CodeAgentCapturePage.Type;

export const CodeAgentPendingKnowledgeQuery = Schema.Struct({
  projectId: id,
  after: Schema.optionalKey(id),
  limit: CodeAgentCaptureListQuery.fields.limit,
});
export type CodeAgentPendingKnowledgeQuery = typeof CodeAgentPendingKnowledgeQuery.Type;
export const CodeAgentPendingKnowledgeProposal = Schema.Struct({
  proposalId: id,
  requestId: id,
  requirement: preview,
  key: id,
  title: preview,
});
export type CodeAgentPendingKnowledgeProposal = typeof CodeAgentPendingKnowledgeProposal.Type;
export const CodeAgentPendingKnowledgePage = Schema.Struct({
  items: Schema.Array(CodeAgentPendingKnowledgeProposal),
  nextCursor: Schema.NullOr(id),
});

const command = { projectId: id, commandId: CommandId, draftId: id, expectedRevision: PositiveInt };
export const CodeAgentCaptureCommand = Schema.Union([
  Schema.Struct({ ...command, action: Schema.Literal("edit"), content: CodeAgentCaptureContent }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("target"),
    key: Schema.NullOr(id),
    baseVersion: nonNegative,
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("approve"),
    reviewedHash: hash,
    confirm: Schema.Boolean,
  }),
  Schema.Struct({ ...command, action: Schema.Literal("cover"), key: id, baseVersion: PositiveInt }),
  Schema.Struct({ ...command, action: Schema.Literals(["ignore", "restore", "retry-writeback"]) }),
]);
export type CodeAgentCaptureCommand = typeof CodeAgentCaptureCommand.Type;

export function capturePreviewBody(
  source: CodeAgentCapturePublicSource,
  content: CodeAgentCaptureContent,
  base: CodeAgentCaptureVersion | null,
) {
  if (source.kind !== "acceptance" || !source.condition) return content.body.trim();
  const action = content.expectedAction?.trim();
  if (
    !action ||
    !hasKnowledgeExcerptContent(source.condition) ||
    !hasKnowledgeExcerptContent(action)
  )
    return "";
  const steps = `当满足以下条件时，执行对应动作并结束本次判断。\n条件：${source.condition.trim()}\n动作：${action}`;
  return base ? `${steps}\n\n其他情况沿用以下规则：\n${base.content.body}` : steps;
}
