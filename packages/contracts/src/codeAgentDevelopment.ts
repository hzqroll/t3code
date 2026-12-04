import * as Schema from "effect/Schema";
import { CommandId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

import {
  CodeAgentDependencySelection,
  CodeAgentDependencyPreview,
  CodeAgentDependencyBinding,
} from "./codeAgentDependency.ts";
export * from "./codeAgentDependency.ts";

const name = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const note = Schema.String.check(Schema.isMaxLength(2000));
const id = TrimmedNonEmptyString;
export const CodeAgentRoute = Schema.Literals(["simple", "full"]);
export const CodeAgentRecommendation = Schema.Struct({
  route: CodeAgentRoute,
  repositoryId: Schema.NullOr(Schema.String),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(1500)),
  acceptance: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(500))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8),
  ),
  question: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
});
export const CodeAgentAuthorResult = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("candidate"),
    summary: name,
    checks: Schema.Array(note).check(Schema.isMaxLength(10)),
  }),
  Schema.Struct({
    outcome: Schema.Literal("upgrade"),
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  }),
]);
export const CodeAgentDevelopmentCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("create-project"), commandId: CommandId, name }),
  Schema.Struct({
    action: Schema.Literal("save-repository"),
    commandId: CommandId,
    projectId: id,
    repositoryId: Schema.optionalKey(id),
    expectedVersion: Schema.optionalKey(PositiveInt),
    name,
    folder: Schema.String.check(Schema.isMaxLength(4096)),
    baseBranch: Schema.String.check(Schema.isMaxLength(255)),
  }),
  Schema.Struct({
    action: Schema.Literal("submit"),
    commandId: CommandId,
    projectId: id,
    requirement: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  }),
  Schema.Struct({ action: Schema.Literal("plan"), requestId: id, profileId: id }),
  Schema.Struct({
    action: Schema.Literal("select-route"),
    commandId: CommandId,
    requestId: id,
    expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    route: CodeAgentRoute,
    repositoryId: Schema.NullOr(id),
    note,
    dependency: Schema.optionalKey(CodeAgentDependencySelection),
  }),
  Schema.Struct({ action: Schema.Literal("start-author"), requestId: id, version: PositiveInt }),
]);
export type CodeAgentDevelopmentCommand = typeof CodeAgentDevelopmentCommand.Type;
const repository = Schema.Struct({
  id,
  name,
  version: PositiveInt,
  folder: Schema.String,
  baseBranch: Schema.String,
  baseSha: Schema.NullOr(Schema.String),
  blocker: Schema.NullOr(Schema.String),
});
const decision = Schema.Struct({
  version: PositiveInt,
  route: CodeAgentRoute,
  repositoryId: Schema.NullOr(id),
  note: Schema.String,
  decidedAt: Schema.Int,
  dependency: Schema.optionalKey(CodeAgentDependencyPreview),
});
const attempt = Schema.Struct({
  id,
  routeVersion: Schema.Int,
  kind: Schema.Literals(["plan", "author"]),
  model: Schema.String,
  profileId: id,
  hostRunId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  status: Schema.String,
  detail: Schema.NullOr(Schema.String),
});
export const CodeAgentCandidate = Schema.Struct({
  repositoryId: id,
  repositoryVersion: PositiveInt,
  worktree: Schema.String,
  baseBranch: Schema.String,
  baseSha: Schema.String,
  branch: Schema.String,
  sha: Schema.String,
  summary: Schema.String,
  checks: Schema.Array(Schema.String),
  dependency: Schema.optionalKey(CodeAgentDependencyBinding),
});
export type CodeAgentCandidate = typeof CodeAgentCandidate.Type;
const request = Schema.Struct({
  id,
  requirement: Schema.String,
  recommendation: Schema.NullOr(CodeAgentRecommendation),
  decisions: Schema.Array(decision),
  attempts: Schema.Array(attempt),
  outcomes: Schema.Array(
    Schema.Struct({
      routeVersion: PositiveInt,
      result: Schema.Union([
        Schema.Struct({ outcome: Schema.Literal("candidate"), candidate: CodeAgentCandidate }),
        Schema.Struct({ outcome: Schema.Literal("upgrade"), reason: Schema.String }),
      ]),
    }),
  ),
});
export const CodeAgentDevelopmentState = Schema.Struct({
  profiles: Schema.Array(Schema.Struct({ id, model: Schema.String })),
  projects: Schema.Array(
    Schema.Struct({
      id,
      name,
      repositories: Schema.Array(repository),
      requests: Schema.Array(request),
    }),
  ),
});
export type CodeAgentDevelopmentState = typeof CodeAgentDevelopmentState.Type;
