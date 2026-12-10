import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId, type CodeAgentCaptureDraft } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

const captureRevision = Atom.family((_key: string) => Atom.make(0));
const captureSignals = Atom.family((key: string) => {
  const [environmentId] = JSON.parse(key) as [string, string];
  const project = captureRevision(key);
  const environment = captureRevision(JSON.stringify([environmentId]));
  return Atom.make((get) => get(project) + get(environment));
});
function captureRefreshTrigger(target: {
  environmentId: EnvironmentId;
  input: { projectId: string };
}) {
  return captureSignals(JSON.stringify([target.environmentId, target.input.projectId]));
}
function refreshCaptureViews(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  projectId?: string,
) {
  const signal = captureRevision(
    JSON.stringify(projectId ? [environmentId, projectId] : [environmentId]),
  );
  return Effect.sync(() => registry.set(signal, registry.get(signal) + 1));
}
const chatReceiptRevision = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));
const afterCapture = Effect.fn("codeAgent.afterCapture")(function* (
  { environmentId }: { environmentId: EnvironmentId },
  registry: AtomRegistry.AtomRegistry,
  draft: CodeAgentCaptureDraft,
) {
  yield* refreshCaptureViews(registry, environmentId, draft.projectId);
  if (draft.source.kind === "chat") {
    const signal = chatReceiptRevision(environmentId);
    registry.set(signal, registry.get(signal) + 1);
  }
});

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
  onSuccess: ({ environmentId, input }, registry) =>
    input.action === "capture-receipt" || (input.action === "decide" && input.reusableConclusion)
      ? refreshCaptureViews(registry, environmentId)
      : Effect.void,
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
  onSuccess: ({ environmentId, input }, registry) =>
    input.action === "capture-document" ||
    input.action === "decide-asset" ||
    input.action === "propose-knowledge" ||
    (input.action === "propose-asset" && input.content.kind === "knowledge") ||
    (input.action === "decide-document" && input.reusableConclusion)
      ? refreshCaptureViews(registry, environmentId)
      : Effect.void,
});

export const codeAgentChatReceipts = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentChatReceipts,
  tag: WS_METHODS.codeAgentChatReceipts,
  refreshTrigger: ({ environmentId }) => chatReceiptRevision(environmentId),
  staleTimeMs: 0,
  idleTtlMs: 0,
});
export const codeAgentChatSource = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentChatSource,
  tag: WS_METHODS.codeAgentChatSource,
  staleTimeMs: 0,
  idleTtlMs: 0,
});
export const codeAgentChatShare = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentChatShare,
  tag: WS_METHODS.codeAgentChatShare,
  onSuccess: afterCapture,
});
export const codeAgentChatExcerpt = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentChatExcerpt,
  tag: WS_METHODS.codeAgentChatExcerpt,
  staleTimeMs: 0,
  idleTtlMs: 0,
});
export const codeAgentCaptureProposals = createEnvironmentRpcQueryAtomFamily(
  connectionAtomRuntime,
  {
    label: WS_METHODS.codeAgentCaptureProposals,
    tag: WS_METHODS.codeAgentCaptureProposals,
    staleTimeMs: 0,
    idleTtlMs: 0,
    refreshTrigger: captureRefreshTrigger,
  },
);
export const codeAgentCaptureGet = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentCaptureGet,
  tag: WS_METHODS.codeAgentCaptureGet,
  refreshTrigger: captureRefreshTrigger,
  staleTimeMs: 0,
  idleTtlMs: 0,
});
export const codeAgentCaptureReceipt = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentCaptureReceipt,
  tag: WS_METHODS.codeAgentCaptureReceipt,
  staleTimeMs: 0,
  idleTtlMs: 0,
});
export const codeAgentCaptureList = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentCaptureList,
  tag: WS_METHODS.codeAgentCaptureList,
  refreshTrigger: captureRefreshTrigger,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

export const codeAgentCaptureAssistRead = createEnvironmentRpcQueryAtomFamily(
  connectionAtomRuntime,
  {
    label: WS_METHODS.codeAgentCaptureAssistRead,
    tag: WS_METHODS.codeAgentCaptureAssistRead,
    refreshTrigger: captureRefreshTrigger,
    staleTimeMs: 0,
    idleTtlMs: 0,
  },
);
export const codeAgentCaptureAssistRun = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentCaptureAssistRun,
  tag: WS_METHODS.codeAgentCaptureAssistRun,
});
export const codeAgentCaptureWrite = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentCaptureWrite,
  tag: WS_METHODS.codeAgentCaptureWrite,
  onSuccess: afterCapture,
});

export const codeAgentCaptureVersion = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentCaptureVersion,
  tag: WS_METHODS.codeAgentCaptureVersion,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

export const codeAgentCaptureAuthor = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: WS_METHODS.codeAgentCaptureAuthor,
  tag: WS_METHODS.codeAgentCaptureAuthor,
  onSuccess: afterCapture,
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

export const codeAgentKnowledgeProjects = createEnvironmentRpcQueryAtomFamily(
  connectionAtomRuntime,
  {
    label: WS_METHODS.codeAgentKnowledgeProjects,
    tag: WS_METHODS.codeAgentKnowledgeProjects,
    staleTimeMs: 0,
    idleTtlMs: 0,
  },
);

export const codeAgentKnowledgePublished = createEnvironmentRpcQueryAtomFamily(
  connectionAtomRuntime,
  {
    label: WS_METHODS.codeAgentKnowledgePublished,
    tag: WS_METHODS.codeAgentKnowledgePublished,
    staleTimeMs: 0,
    idleTtlMs: 0,
  },
);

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
