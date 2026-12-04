import * as Schema from "effect/Schema";
import { CommandId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CodeAgentReviewError = Schema.Literals([
  "owner-required",
  "invalid-code",
  "already-paired",
  "stale-revision",
  "already-decided",
  "command-conflict",
  "storage-unavailable",
  "stage-unavailable",
]);
export class CodeAgentRequestError extends Schema.TaggedError<CodeAgentRequestError>()(
  "CodeAgentRequestError",
  {
    reason: CodeAgentReviewError,
    message: Schema.String,
  },
) {}

export const CodeAgentDecision = Schema.Literals(["approve", "return"]);
const Body = TrimmedNonEmptyString.check(Schema.isMaxLength(32_768));
const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const RevisionRef = { revision: PositiveInt, bodyHash: Hash };
export const CodeAgentReviseInput = Schema.Struct({
  ...RevisionRef,
  commandId: CommandId,
  body: Body,
});
export type CodeAgentReviseInput = typeof CodeAgentReviseInput.Type;
export const CodeAgentDecideInput = Schema.Struct({
  ...RevisionRef,
  commandId: CommandId,
  decision: CodeAgentDecision,
  note: Schema.String.check(Schema.isMaxLength(2000)),
});
export type CodeAgentDecideInput = typeof CodeAgentDecideInput.Type;
export const CodeAgentReceipt = Schema.Struct({
  ...RevisionRef,
  commandId: CommandId,
  decision: CodeAgentDecision,
  note: Schema.String,
  decidedAt: Schema.Int,
});
export type CodeAgentReceipt = typeof CodeAgentReceipt.Type;
export const CodeAgentRevision = Schema.Struct({
  ...RevisionRef,
  body: Body,
  expiresAt: Schema.Int,
  receipt: Schema.NullOr(CodeAgentReceipt),
});
export type CodeAgentRevision = typeof CodeAgentRevision.Type;
export const CodeAgentReview = Schema.Union([
  Schema.Struct({ paired: Schema.Literal(false) }),
  Schema.Struct({
    paired: Schema.Literal(true),
    current: CodeAgentRevision,
    previous: Schema.Array(CodeAgentRevision),
  }),
]);
export type CodeAgentReview = typeof CodeAgentReview.Type;
export const CodeAgentPairing = Schema.Struct({
  code: TrimmedNonEmptyString,
  expiresAt: Schema.Int,
});

export const CodeAgentRole = Schema.Literals(["author", "reviewer"]);
export const CodeAgentStartStage = Schema.Struct({
  ...RevisionRef,
  role: CodeAgentRole,
  profileId: TrimmedNonEmptyString,
  generation: PositiveInt,
});
export type CodeAgentStartStage = typeof CodeAgentStartStage.Type;
export const CodeAgentEvidenceRef = Schema.Struct({
  attemptId: Schema.String,
  receipt: Schema.String,
  sha256: Hash,
  url: Schema.String,
  clickedAt: Schema.Int,
  capturedAt: Schema.Int,
  width: PositiveInt,
  height: PositiveInt,
});
export const CodeAgentStages = Schema.Struct({
  evidence: Schema.Array(CodeAgentEvidenceRef),
  profiles: Schema.Array(
    Schema.Struct({ id: Schema.String, role: CodeAgentRole, model: Schema.String }),
  ),
  attempts: Schema.Array(
    Schema.Struct({
      attemptId: Schema.String,
      revision: PositiveInt,
      role: CodeAgentRole,
      generation: PositiveInt,
      model: Schema.String,
      hostRunId: Schema.NullOr(Schema.String),
      threadId: Schema.NullOr(Schema.String),
      status: Schema.String,
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});
