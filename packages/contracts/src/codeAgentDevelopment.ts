import * as Schema from "effect/Schema";
import { CommandId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

import {
  CodeAgentDependencySelection,
  CodeAgentDependencyPreview,
  CodeAgentDependencyBinding,
} from "./codeAgentDependency.ts";
import {
  CodeAgentKnowledgeCapture,
  CodeAgentKnowledgeCategoriesByScope,
} from "./codeAgentGovernance.ts";
import { CodeAgentKnowledgePath } from "./codeAgentKnowledge.ts";
export * from "./codeAgentDependency.ts";

const name = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const note = Schema.String.check(Schema.isMaxLength(2000));
const id = TrimmedNonEmptyString;
export const CodeAgentRoute = Schema.Literals(["simple", "full"]);
export const CodeAgentKnowledgeCitation = Schema.Struct({
  reference: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  use: TrimmedNonEmptyString.check(Schema.isMaxLength(600)),
});
export type CodeAgentKnowledgeCitation = typeof CodeAgentKnowledgeCitation.Type;
const knowledgeCitations = Schema.optionalKey(
  Schema.Array(CodeAgentKnowledgeCitation).check(Schema.isMaxLength(8)),
);
export const CodeAgentRouteReviewResult = Schema.Struct({
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  findings: Schema.Array(note).check(Schema.isMaxLength(10)),
  knowledgeCitations,
});
export const CodeAgentRecommendation = Schema.Struct({
  route: CodeAgentRoute,
  repositoryId: Schema.NullOr(Schema.String),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(1500)),
  acceptance: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(500))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8),
  ),
  question: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  knowledgeCitations,
});
const knowledgeSuggestions = Schema.optionalKey(
  Schema.Array(
    Schema.Struct({
      body: TrimmedNonEmptyString.check(Schema.isMaxLength(4000)),
      capture: Schema.Struct({
        ...CodeAgentKnowledgeCapture.fields,
        category: Schema.Literals(CodeAgentKnowledgeCategoriesByScope.project),
      }),
    }),
  ).check(Schema.isMaxLength(3)),
);
export const CodeAgentAuthorResult = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("candidate"),
    summary: name,
    checks: Schema.Array(note).check(Schema.isMaxLength(10)),
    knowledgeSuggestions,
    knowledgeCitations,
  }),
  Schema.Struct({
    outcome: Schema.Literal("upgrade"),
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  }),
]);
export const CodeAgentDevelopmentCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("create-project"),
    commandId: CommandId,
    name,
    knowledgePath: Schema.optionalKey(Schema.NullOr(CodeAgentKnowledgePath)),
  }),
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
  Schema.Struct({
    action: Schema.Literal("start-reviewer"),
    requestId: id,
    version: PositiveInt,
    profileId: id,
    expectedAttemptId: Schema.optionalKey(id),
  }),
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
  kind: Schema.Literals(["plan", "author", "reviewer"]),
  model: Schema.String,
  profileId: id,
  hostRunId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  status: Schema.String,
  detail: Schema.NullOr(Schema.String),
  knowledge: Schema.optionalKey(
    Schema.Struct({
      provided: Schema.Array(
        Schema.Struct({
          reference: Schema.String,
          contentHash: Schema.String,
          requiredCommit: Schema.NullOr(Schema.String),
          verifiedIn: Schema.Array(Schema.String),
        }),
      ),
      cited: Schema.Array(CodeAgentKnowledgeCitation),
    }),
  ),
  review: Schema.optionalKey(CodeAgentRouteReviewResult),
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
  knowledgeSuggestions,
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
      attemptId: Schema.optionalKey(id),
      routeVersion: PositiveInt,
      result: Schema.Union([
        Schema.Struct({ outcome: Schema.Literal("candidate"), candidate: CodeAgentCandidate }),
        Schema.Struct({ outcome: Schema.Literal("upgrade"), reason: Schema.String }),
      ]),
    }),
  ),
});
const profile = Schema.Struct({ id, model: Schema.String });
export const CodeAgentDevelopmentState = Schema.Struct({
  profiles: Schema.Array(profile),
  reviewerProfiles: Schema.optionalKey(Schema.Array(profile)),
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
