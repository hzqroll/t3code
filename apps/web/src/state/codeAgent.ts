import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";

export const codeAgentStatus = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "codeAgent.status",
  tag: WS_METHODS.codeAgentStatus,
  staleTimeMs: 0,
});

export const codeAgentDevelopment = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentDevelopment,
  tag: WS_METHODS.codeAgentDevelopment,
  staleTimeMs: 0,
  idleTtlMs: 0,
});
export const codeAgentDevelopmentWrite = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentDevelopmentWrite,
  tag: WS_METHODS.codeAgentDevelopmentWrite,
});

export const codeAgentReview = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "codeAgent.review",
  tag: WS_METHODS.codeAgentReview,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

export const codeAgentClaim = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentClaim,
  tag: WS_METHODS.codeAgentClaim,
});

export const codeAgentInvite = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentInvite,
  tag: WS_METHODS.codeAgentInvite,
});

export const codeAgentUnpair = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentUnpair,
  tag: WS_METHODS.codeAgentUnpair,
});

export const codeAgentRevise = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentRevise,
  tag: WS_METHODS.codeAgentRevise,
});

export const codeAgentDecide = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentDecide,
  tag: WS_METHODS.codeAgentDecide,
});

export const codeAgentStages = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentStages,
  tag: WS_METHODS.codeAgentStages,
  staleTimeMs: 0,
  idleTtlMs: 0,
});
export const codeAgentStartStage = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentStartStage,
  tag: WS_METHODS.codeAgentStartStage,
});

export const codeAgentEvidence = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentEvidence,
  tag: WS_METHODS.codeAgentEvidence,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

export const codeAgentDependencyPreview = createEnvironmentRpcQueryAtomFamily(
  connectionAtomRuntime,
  {
    label: WS_METHODS.codeAgentDependencyPreview,
    tag: WS_METHODS.codeAgentDependencyPreview,
    staleTimeMs: 0,
    idleTtlMs: 0,
  },
);

export const codeAgentAcceptanceRead = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentAcceptanceRead,
  tag: WS_METHODS.codeAgentAcceptanceRead,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

export const codeAgentAcceptanceWrite = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentAcceptanceWrite,
  tag: WS_METHODS.codeAgentAcceptanceWrite,
});

export const codeAgentGovernanceRead = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentGovernanceRead,
  tag: WS_METHODS.codeAgentGovernanceRead,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

export const codeAgentGovernanceWrite = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentGovernanceWrite,
  tag: WS_METHODS.codeAgentGovernanceWrite,
});

export const codeAgentKnowledgeRead = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentKnowledgeRead,
  tag: WS_METHODS.codeAgentKnowledgeRead,
  staleTimeMs: 0,
  idleTtlMs: 0,
  refreshIntervalMs: 10_000,
});

export const codeAgentKnowledgeWrite = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentKnowledgeWrite,
  tag: WS_METHODS.codeAgentKnowledgeWrite,
});

export const codeAgentDeliveryRead = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentDeliveryRead,
  tag: WS_METHODS.codeAgentDeliveryRead,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

export const codeAgentDeliveryReconcile = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentDeliveryReconcile,
  tag: WS_METHODS.codeAgentDeliveryReconcile,
});

export const codeAgentValidationImage = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentValidationImage,
  tag: WS_METHODS.codeAgentValidationImage,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

export const codeAgentValidationList = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentValidationList,
  tag: WS_METHODS.codeAgentValidationList,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

export const codeAgentDeploymentRead = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentDeploymentRead,
  tag: WS_METHODS.codeAgentDeploymentRead,
  staleTimeMs: 0,
  idleTtlMs: 0,
});
export const codeAgentDeploymentWrite = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentDeploymentWrite,
  tag: WS_METHODS.codeAgentDeploymentWrite,
});
