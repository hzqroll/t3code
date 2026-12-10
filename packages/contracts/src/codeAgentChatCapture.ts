import { CodeAgentKnowledgeCategory } from "./codeAgentGovernance.ts";
import * as Schema from "effect/Schema";
import { MessageId, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CodeAgentChatSource = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  start: Schema.optionalKey(NonNegativeInt),
});
export type CodeAgentChatSource = typeof CodeAgentChatSource.Type;

const id = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const CodeAgentChatCapture = Schema.Struct({
  ...CodeAgentChatSource.fields,
  projectId: id,
  start: NonNegativeInt,
  excerpt: TrimmedNonEmptyString.check(Schema.isMaxLength(4000)),
  sourceHash: hash,
  publicSource: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
});
export type CodeAgentChatCapture = typeof CodeAgentChatCapture.Type;
export const CodeAgentChatSelection = Schema.Struct({
  text: Schema.String,
  start: NonNegativeInt,
  length: NonNegativeInt,
  sourceHash: hash,
  suggestedProjectId: Schema.NullOr(id),
  projects: Schema.Array(Schema.Struct({ id, name: Schema.String })),
  captures: Schema.Array(
    Schema.Struct({ draftId: id, projectId: id, start: NonNegativeInt, end: NonNegativeInt }),
  ),
});
export type CodeAgentChatSelection = typeof CodeAgentChatSelection.Type;

export const CodeAgentChatExcerptRef = Schema.Struct({
  messageId: MessageId,
  start: NonNegativeInt,
  end: NonNegativeInt,
  sourceHash: hash,
});
export type CodeAgentChatExcerptRef = typeof CodeAgentChatExcerptRef.Type;

export const CodeAgentChatReceiptQuery = Schema.Struct({
  threadId: ThreadId,
  messageIds: Schema.Array(MessageId).check(Schema.isMinLength(1), Schema.isMaxLength(80)),
});
export type CodeAgentChatReceiptQuery = typeof CodeAgentChatReceiptQuery.Type;
const receiptProject = {
  messageId: MessageId,
  projectId: id,
  projectName: Schema.String,
  category: CodeAgentKnowledgeCategory,
};
export const CodeAgentChatReceipt = Schema.Union([
  Schema.Struct({
    ...receiptProject,
    kind: Schema.Literal("draft"),
    draftId: id,
    state: Schema.Literals(["open", "ignored", "covered"]),
  }),
  Schema.Struct({
    ...receiptProject,
    kind: Schema.Literal("published"),
    proposalId: id,
    version: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
]);
export type CodeAgentChatReceipt = typeof CodeAgentChatReceipt.Type;
