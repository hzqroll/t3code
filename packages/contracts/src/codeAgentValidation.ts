import * as Schema from "effect/Schema";
import { CommandId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const sha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const entry = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^\/[A-Za-z0-9][A-Za-z0-9._/-]*$/u),
);
const label = TrimmedNonEmptyString.check(Schema.isMaxLength(400));
export const CodeAgentBrowserCriterion = Schema.Struct({
  entry,
  selector: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  before: label,
  after: label,
  disableAfter: Schema.Boolean,
  width: Schema.Int.check(Schema.isBetween({ minimum: 320, maximum: 2560 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 1440 })),
});
export type CodeAgentBrowserCriterion = typeof CodeAgentBrowserCriterion.Type;
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const applicationCriterion = Schema.Struct({
  kind: Schema.Literal("application"),
  profileSha256: digest,
});
export type CodeAgentApplicationCriterion = typeof applicationCriterion.Type;
export const CodeAgentValidationCriterion = Schema.Union([
  applicationCriterion,
  CodeAgentBrowserCriterion,
]);

export const CodeAgentScriptObservation = Schema.Struct({
  profileSha256: digest,
  buildScriptSha256: digest,
  testScriptSha256: digest,
  artifactSha256: Schema.NullOr(digest),
  buildExit: Schema.NullOr(Schema.Int),
  testExit: Schema.NullOr(Schema.Int),
  responseStatus: Schema.NullOr(Schema.Int),
  responseSha256: Schema.NullOr(digest),
  output: Schema.String,
  outputSha256: digest,
});
export type CodeAgentScriptObservation = typeof CodeAgentScriptObservation.Type;
export const CodeAgentValidationRun = Schema.Struct({
  commandId: CommandId,
  requestId: TrimmedNonEmptyString,
  routeVersion: PositiveInt,
  candidateSha: sha,
  criterion: CodeAgentValidationCriterion,
});
export type CodeAgentValidationRun = typeof CodeAgentValidationRun.Type;

export const CodeAgentRunningVersion = Schema.Struct({ sha, tree: sha });
export type CodeAgentRunningVersion = typeof CodeAgentRunningVersion.Type;
const observedButton = Schema.Struct({ text: Schema.String, disabled: Schema.Boolean });
export const CodeAgentValidationReceipt = Schema.Struct({
  id: TrimmedNonEmptyString,
  requestId: TrimmedNonEmptyString,
  routeVersion: PositiveInt,
  candidateSha: sha,
  round: PositiveInt,
  criterion: CodeAgentValidationCriterion,
  startedAt: Schema.Int,
  completedAt: Schema.Int,
  status: Schema.Literals(["recorded", "diagnostic"]),
  reason: Schema.NullOr(
    Schema.Literals([
      "dirty-worktree",
      "wrong-checkout",
      "wrong-runtime-version",
      "browser-assertion-failed",
      "runtime-unavailable",
      "superseded",
      "unapproved-profile",
      "build-failed",
      "api-assertion-failed",
      "script-failed",
    ]),
  ),
  observedStart: Schema.NullOr(CodeAgentRunningVersion),
  observedEnd: Schema.NullOr(CodeAgentRunningVersion),
  before: Schema.NullOr(observedButton),
  after: Schema.NullOr(observedButton),
  samePage: Schema.NullOr(Schema.Boolean),
  imageSha: Schema.NullOr(Schema.String),
  script: Schema.optionalKey(CodeAgentScriptObservation),
});
export type CodeAgentValidationReceipt = typeof CodeAgentValidationReceipt.Type;
