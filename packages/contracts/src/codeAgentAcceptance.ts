import * as Schema from "effect/Schema";
import { CommandId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CodeAgentValidationCriterion } from "./codeAgentValidation.ts";

const id = TrimmedNonEmptyString;
const note = TrimmedNonEmptyString.check(Schema.isMaxLength(2000));
const sha = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));
const fingerprint = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const CodeAgentAcceptanceQuery = Schema.Struct({
  requestId: id,
  baselineId: Schema.optionalKey(id),
});
const conditions = Schema.Array(CodeAgentValidationCriterion).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(24),
);
export const CodeAgentAcceptancePlan = Schema.Struct({
  routeVersion: PositiveInt,
  candidateSha: sha,
  basis: note,
  conditions,
  targetRounds: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 20 })),
});
const common = { requestId: id, commandId: CommandId };
const finding = Schema.Struct({
  roundId: id,
  receiptId: id,
  condition: note,
  expectedAction: Schema.optionalKey(note),
});
export const CodeAgentAcceptanceCommand = Schema.Union([
  Schema.Struct({
    ...common,
    action: Schema.Literal("freeze"),
    expectedBaseline: Schema.NullOr(id),
    plan: CodeAgentAcceptancePlan,
  }),
  Schema.Struct({ ...common, action: Schema.Literal("run-round"), baselineId: id }),
  Schema.Struct({
    ...common,
    action: Schema.Literal("decide"),
    baselineId: id,
    reportHash: fingerprint,
    decision: Schema.Literals(["approve", "return", "request-evidence"]),
    note,
    reusableConclusion: Schema.optionalKey(finding),
  }),
  Schema.Struct({
    ...common,
    action: Schema.Literal("capture-receipt"),
    baselineId: id,
    reportHash: fingerprint,
    finding,
  }),
]);
export type CodeAgentAcceptanceCommand = typeof CodeAgentAcceptanceCommand.Type;
const round = Schema.Struct({
  id,
  number: PositiveInt,
  status: Schema.Literals(["passed", "blocked", "failed", "incomplete"]),
  receiptIds: Schema.Array(id),
  blockers: Schema.Array(Schema.String),
});
export type CodeAgentAcceptanceRound = typeof round.Type;
export const CodeAgentAcceptanceReport = Schema.Struct({
  requestId: id,
  baselineId: Schema.NullOr(id),
  plan: Schema.NullOr(CodeAgentAcceptancePlan),
  repository: Schema.NullOr(id),
  reportHash: Schema.NullOr(fingerprint),
  rounds: Schema.Array(round),
  earlierBaselines: Schema.optionalKey(Schema.Array(id)),
  captureDrafts: Schema.optionalKey(Schema.Array(Schema.Struct({ receiptId: id, draftId: id }))),
  validRounds: Schema.Int,
  blockers: Schema.Array(Schema.String),
  decision: Schema.NullOr(
    Schema.Struct({
      id,
      decision: Schema.Literals(["approve", "return", "request-evidence"]),
      reportHash: fingerprint,
      note,
      at: Schema.Int,
    }),
  ),
});
export type CodeAgentAcceptanceReport = typeof CodeAgentAcceptanceReport.Type;
