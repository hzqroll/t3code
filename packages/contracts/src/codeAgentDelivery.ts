import * as Schema from "effect/Schema";
import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CodeAgentDeliveryInput = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  decisionId: TrimmedNonEmptyString,
});
export type CodeAgentDeliveryInput = typeof CodeAgentDeliveryInput.Type;

export const CodeAgentPullObservation = Schema.Struct({
  repository: TrimmedNonEmptyString,
  sourceBranch: TrimmedNonEmptyString,
  targetBranch: TrimmedNonEmptyString,
  sourceSha: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  observedAt: Schema.Int,
});
export type CodeAgentPullObservation = typeof CodeAgentPullObservation.Type;

export const CodeAgentDeliveryRow = Schema.Struct({
  repositoryId: TrimmedNonEmptyString,
  repository: Schema.NullOr(TrimmedNonEmptyString),
  sourceSha: TrimmedNonEmptyString,
  status: Schema.Literals(["pending", "verified", "blocked"]),
  message: Schema.String,
  pull: Schema.NullOr(CodeAgentPullObservation),
});
export type CodeAgentDeliveryRow = typeof CodeAgentDeliveryRow.Type;
export const CodeAgentDeliveryReport = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  decisionId: TrimmedNonEmptyString,
  status: Schema.Literals(["pending", "partial", "blocked", "delivered"]),
  repositories: Schema.Array(CodeAgentDeliveryRow),
  verifiedAt: Schema.NullOr(Schema.Int),
});
export type CodeAgentDeliveryReport = typeof CodeAgentDeliveryReport.Type;

const name = TrimmedNonEmptyString.check(Schema.isMaxLength(160));
export const CodeAgentDeploymentQuery = Schema.Struct({
  requestId: name,
  routeVersion: PositiveInt,
});
export type CodeAgentDeploymentQuery = typeof CodeAgentDeploymentQuery.Type;
export const CodeAgentDeploymentService = Schema.Struct({
  name,
  candidateRequestId: name,
  candidateRouteVersion: PositiveInt,
  versionUrl: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
});
export type CodeAgentDeploymentService = typeof CodeAgentDeploymentService.Type;
export const CodeAgentDeploymentWrite = Schema.Struct({
  ...CodeAgentDeploymentQuery.fields,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  services: Schema.Array(CodeAgentDeploymentService).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(24),
  ),
});
export type CodeAgentDeploymentWrite = typeof CodeAgentDeploymentWrite.Type;
const fullSha = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));
export const CodeAgentDeploymentVersion = Schema.Struct({
  sha: fullSha,
  build: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  deploymentId: name,
  generation: name,
});
export type CodeAgentDeploymentVersion = typeof CodeAgentDeploymentVersion.Type;
export const CodeAgentDeploymentObservation = Schema.Struct({
  name,
  repositoryId: name,
  candidateSha: fullSha,
  observed: Schema.NullOr(CodeAgentDeploymentVersion),
  checkedAt: Schema.Int,
  problem: Schema.NullOr(name),
});
export type CodeAgentDeploymentObservation = typeof CodeAgentDeploymentObservation.Type;
export const CodeAgentDeploymentReport = Schema.Struct({
  ...CodeAgentDeploymentQuery.fields,
  revision: Schema.Int,
  fingerprint: Schema.NullOr(name),
  services: Schema.Array(CodeAgentDeploymentService),
  round: Schema.NullOr(
    Schema.Struct({
      id: name,
      start: Schema.Array(CodeAgentDeploymentObservation),
      end: Schema.NullOr(Schema.Array(CodeAgentDeploymentObservation)),
    }),
  ),
});
export type CodeAgentDeploymentReport = typeof CodeAgentDeploymentReport.Type;
