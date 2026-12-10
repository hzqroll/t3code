import * as Schema from "effect/Schema";
import { CommandId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CodeAgentValidationCriterion } from "./codeAgentValidation.ts";

const id = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const text = TrimmedNonEmptyString.check(Schema.isMaxLength(32_768));
const note = Schema.String.check(Schema.isMaxLength(2000));
const sha = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const nonNegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const stage = Schema.Literals(["requirement", "design"]);
const scope = Schema.Literals(["project", "global"]);
const decision = Schema.Literals(["approve", "return"]);
const context = { requestId: id, routeVersion: PositiveInt };
const command = { ...context, commandId: CommandId };
const doc = { stage, revision: PositiveInt, bodyHash: hash };
const documentExcerpt = Schema.Struct({ start: nonNegative, end: PositiveInt });
export const CodeAgentGovernanceQuery = Schema.Struct({
  ...context,
  candidateSha: Schema.optionalKey(sha),
});
export type CodeAgentGovernanceQuery = typeof CodeAgentGovernanceQuery.Type;

export const CodeAgentKnowledgeCategoriesByScope = {
  global: ["troubleshooting-sop", "verification-recovery"],
  project: [
    "domain-model",
    "data-model",
    "business-rule",
    "system-boundary",
    "integration-contract",
    "acceptance-rule",
    "design-decision",
    "operations",
  ],
} as const;
export const hasKnowledgeExcerptContent = (text: string) => /[\p{L}\p{N}\p{S}]/u.test(text);

export const CodeAgentKnowledgeCategory = Schema.Literals([
  ...CodeAgentKnowledgeCategoriesByScope.global,
  ...CodeAgentKnowledgeCategoriesByScope.project,
]);
export type CodeAgentKnowledgeCategory = typeof CodeAgentKnowledgeCategory.Type;
const captureText = TrimmedNonEmptyString.check(Schema.isMaxLength(2000));
export const CodeAgentKnowledgeCapture = Schema.Struct({
  category: CodeAgentKnowledgeCategory,
  decisionUse: captureText,
  applicability: captureText,
  reviewWhen: Schema.optionalKey(captureText),
});
export type CodeAgentKnowledgeCapture = typeof CodeAgentKnowledgeCapture.Type;

export const CodeAgentKnowledgeContent = Schema.Struct({
  kind: Schema.Literal("knowledge"),
  body: text,
  source: text,
  capture: Schema.optionalKey(CodeAgentKnowledgeCapture),
});
export type CodeAgentKnowledgeContent = typeof CodeAgentKnowledgeContent.Type;
export const GovernanceAssetContent = Schema.Union([
  CodeAgentKnowledgeContent,
  Schema.Struct({
    kind: Schema.Literal("case"),
    body: text,
    source: text,
    criterion: CodeAgentValidationCriterion,
    trialReceiptId: id,
  }),
  Schema.Struct({
    kind: Schema.Literal("policy"),
    body: text,
    source: text,
    rounds: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 20 })),
  }),
]);
export type GovernanceAssetContent = typeof GovernanceAssetContent.Type;
const assetKey = { scope, key: id };
export const CodeAgentGovernanceCommand = Schema.Union([
  Schema.Struct({
    ...command,
    action: Schema.Literal("revise-document"),
    stage,
    expectedRevision: nonNegative,
    body: text,
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("decide-document"),
    ...doc,
    decision,
    note,
    reusableConclusion: Schema.optionalKey(documentExcerpt),
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("capture-document"),
    ...doc,
    excerpt: documentExcerpt,
  }),
  Schema.Struct({ ...command, action: Schema.Literal("raise-question"), ...doc, question: text }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("answer-question"),
    ...doc,
    questionId: id,
    answer: text,
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("propose-asset"),
    ...assetKey,
    baseVersion: nonNegative,
    content: GovernanceAssetContent,
    requiredCommit: Schema.NullOr(sha),
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("propose-knowledge"),
    ...assetKey,
    baseVersion: nonNegative,
    content: Schema.Struct({
      ...CodeAgentKnowledgeContent.fields,
      capture: CodeAgentKnowledgeCapture,
    }),
    requiredCommit: Schema.NullOr(sha),
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("decide-asset"),
    proposalId: id,
    contentHash: hash,
    decision,
    note,
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("restore-asset"),
    ...assetKey,
    proposalId: Schema.optionalKey(id),
    version: PositiveInt,
    expectedVersion: PositiveInt,
    note: text,
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("quarantine-case"),
    ...assetKey,
    expectedVersion: PositiveInt,
    note: text,
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("refresh-snapshot"),
    expectedGeneration: nonNegative,
    note: text,
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("compare-policy"),
    proposalId: id,
    samples: Schema.Array(
      Schema.Struct({ receiptId: id, expectedReady: Schema.Boolean, rationale: text }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("run-case"),
    ...assetKey,
    version: PositiveInt,
    generation: PositiveInt,
    candidateSha: sha,
  }),
  Schema.Struct({
    ...command,
    action: Schema.Literal("record-use"),
    ...assetKey,
    version: PositiveInt,
    generation: PositiveInt,
    candidateSha: sha,
    citation: text,
    receiptId: Schema.NullOr(id),
  }),
]);
export type CodeAgentGovernanceCommand = typeof CodeAgentGovernanceCommand.Type;
const document = Schema.Struct({
  ...doc,
  captureDraftIds: Schema.optionalKey(Schema.Array(id)),
  parentRequirement: Schema.NullOr(PositiveInt),
  body: text,
  decision: Schema.NullOr(decision),
  note: Schema.NullOr(note),
});
const question = Schema.Struct({ id, ...doc, question: text, answer: Schema.NullOr(text) });
const proposal = Schema.Struct({
  id,
  ...assetKey,
  baseVersion: nonNegative,
  content: GovernanceAssetContent,
  contentHash: hash,
  requiredCommit: Schema.NullOr(sha),
  decision: Schema.NullOr(decision),
  note: Schema.NullOr(note),
  version: Schema.NullOr(PositiveInt),
  historicalScope: Schema.optionalKey(Schema.Literal(true)),
  status: Schema.Literals(["active", "quarantined"]),
});
const pinned = Schema.Struct({
  generation: PositiveInt,
  ...assetKey,
  version: PositiveInt,
  proposalId: id,
  status: Schema.Literals(["active", "quarantined"]),
});
const adopted = Schema.Struct({
  generation: PositiveInt,
  ...assetKey,
  version: PositiveInt,
  candidateSha: sha,
  citation: text,
  receiptId: Schema.NullOr(id),
  executionStatus: Schema.NullOr(Schema.Literals(["recorded", "diagnostic"])),
  reason: Schema.NullOr(Schema.String),
});
export const CodeAgentGovernanceState = Schema.Struct({
  documents: Schema.Array(document),
  questions: Schema.Array(question),
  proposals: Schema.Array(proposal),
  comparisons: Schema.Array(
    Schema.Struct({
      proposalId: id,
      receiptId: id,
      rationale: text,
      expectedReady: Schema.Boolean,
      oldReady: Schema.Boolean,
      newReady: Schema.Boolean,
      streak: nonNegative,
    }),
  ),
  candidates: Schema.Array(Schema.Struct({ sha, repositoryId: id })),
  checkedCandidateSha: Schema.NullOr(sha),
  applicability: Schema.Array(
    Schema.Struct({
      proposalId: id,
      requiredCommit: Schema.NullOr(sha),
      status: Schema.Literals(["applicable", "missing-commit", "unknown", "quarantined"]),
    }),
  ),
  generation: nonNegative,
  confirmations: Schema.Array(Schema.Struct({ generation: PositiveInt, note: text, owner: id })),
  snapshot: Schema.Array(pinned),
  uses: Schema.Array(adopted),
});
export type CodeAgentGovernanceState = typeof CodeAgentGovernanceState.Type;
