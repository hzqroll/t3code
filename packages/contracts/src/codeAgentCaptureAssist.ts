import * as Schema from "effect/Schema";
import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const id = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const text = TrimmedNonEmptyString.check(Schema.isMaxLength(2000));
const ref = Schema.Struct({ key: id, version: PositiveInt });
export const CodeAgentCaptureAssistQuery = Schema.Struct({ projectId: id, draftId: id });
export const CodeAgentCaptureAssistInput = Schema.Struct({
  ...CodeAgentCaptureAssistQuery.fields,
  reviewedHash: hash,
  references: Schema.Array(ref).check(Schema.isMaxLength(3)),
  retry: Schema.optionalKey(Schema.Boolean),
});
export type CodeAgentCaptureAssistInput = typeof CodeAgentCaptureAssistInput.Type;
export const CodeAgentCaptureAdvice = Schema.Struct({
  disposition: Schema.Literals(["new", "revise", "covered", "insufficient"]),
  rationale: text,
  suggestedBody: Schema.String.check(Schema.isMaxLength(4000)),
  references: Schema.Array(ref).check(Schema.isMaxLength(3)),
  example: text,
});
export type CodeAgentCaptureAdvice = typeof CodeAgentCaptureAdvice.Type;
export const CodeAgentCaptureAssistResult = Schema.Struct({
  id,
  startedAt: Schema.Number,
  reviewedHash: hash,
  model: Schema.String,
  references: Schema.Array(ref),
  stale: Schema.Boolean,
  status: Schema.Literals(["running", "completed", "failed"]),
  advice: Schema.NullOr(CodeAgentCaptureAdvice),
});
export type CodeAgentCaptureAssistResult = typeof CodeAgentCaptureAssistResult.Type;
