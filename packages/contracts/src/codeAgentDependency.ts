import * as Schema from "effect/Schema";
import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
const id = TrimmedNonEmptyString;
const branch = id.check(Schema.isMaxLength(255));
const sha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const fingerprint = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const CodeAgentDependencySource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("branch"), branch }),
  Schema.Struct({ kind: Schema.Literal("candidate"), requestId: id }),
]);
export type CodeAgentDependencySource = typeof CodeAgentDependencySource.Type;
export const CodeAgentDependencySelection = Schema.Struct({
  start: CodeAgentDependencySource,
  targetBranch: branch,
  fingerprint,
});
export const CodeAgentDependencyPreviewInput = Schema.Struct({
  requestId: id,
  expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  repositoryId: id,
  start: CodeAgentDependencySource,
  targetBranch: branch,
});
export type CodeAgentDependencyPreviewInput = typeof CodeAgentDependencyPreviewInput.Type;
export const CodeAgentDependencyBinding = Schema.Struct({
  repository: id,
  startBranch: branch,
  startSha: sha,
  targetBranch: branch,
  targetSha: sha,
  mergeBase: sha,
  diffHash: fingerprint,
  fingerprint,
});
export type CodeAgentDependencyBinding = typeof CodeAgentDependencyBinding.Type;
export const CodeAgentDependencyPreview = Schema.Struct({
  ...CodeAgentDependencyPreviewInput.fields,
  ...CodeAgentDependencyBinding.fields,
  repositoryVersion: PositiveInt,
  files: Schema.Array(Schema.Struct({ status: Schema.String, path: Schema.String })),
  patch: Schema.String,
});
export type CodeAgentDependencyPreview = typeof CodeAgentDependencyPreview.Type;
