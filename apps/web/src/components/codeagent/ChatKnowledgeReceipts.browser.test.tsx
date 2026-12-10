import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type CodeAgentChatReceipt,
  type CodeAgentCaptureVersion,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { useAtomValue } from "@effect/atom-react";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  codeAgentChatReceipts,
  codeAgentCaptureVersion,
  codeAgentChatShare,
} from "../../state/codeAgent";
import { useEnvironmentScope } from "../../state/session";
import type { MessagesTimelineRow } from "../chat/MessagesTimeline.logic";
import { TimelineRowCtx, type TimelineRowSharedState } from "../chat/timelineRowContext";
import { ChatKnowledgeReceipts, messageReceiptBatches } from "./ChatKnowledgeReceipts";

vi.mock(import("../../state/codeAgent"), () => ({
  codeAgentChatReceipts: vi.fn(),
  codeAgentCaptureVersion: vi.fn(),
  codeAgentChatShare: { permissionAtom: vi.fn() } as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: vi.fn(),
}));
vi.mock(import("./KnowledgeCaptureWorkbench"), () => ({
  KnowledgeCaptureEntry: ({ draftId }: { draftId: string }) => <p>{draftId}</p>,
}));
it("restores a message receipt and opens only its exact approved version from a shared batch", async () => {
  const threadRef = {
    environmentId: EnvironmentId.make("host"),
    threadId: ThreadId.make("origin"),
  };
  const [first, second] = [MessageId.make("first"), MessageId.make("second")] as const;
  const makeRow = (id: MessageId) =>
    ({ kind: "message", message: { id, role: "user", streaming: false } }) as MessagesTimelineRow;
  const batches = messageReceiptBatches([makeRow(first), makeRow(second)]);
  expect(batches.get(first)).toBe(batches.get(second));
  const published: CodeAgentChatReceipt = {
    kind: "published",
    projectId: "p",
    projectName: "Billing",
    category: "business-rule",
    proposalId: "old-release",
    version: 1,
    messageId: first,
  };
  const draft: CodeAgentChatReceipt = {
    kind: "draft",
    projectId: "p",
    projectName: "Billing",
    category: "business-rule",
    draftId: "original-draft",
    state: "open",
    messageId: second,
  };
  vi.mocked(codeAgentChatReceipts).mockReturnValue(
    Atom.make(AsyncResult.success<ReadonlyArray<CodeAgentChatReceipt>>([published, draft])),
  );
  const release: CodeAgentCaptureVersion = {
    proposalId: "old-release",
    key: "settlement",
    version: 1,
    title: "Original rule",
    content: { kind: "knowledge", source: "Approved design", body: "Use the reviewed date." },
    approvedAt: null,
    approvedBy: null,
    requiredCommit: null,
  };
  vi.mocked(codeAgentCaptureVersion).mockReturnValue(
    Atom.make(AsyncResult.success<CodeAgentCaptureVersion | null>(release)),
  );
  const filesystemRead = Atom.make(true);
  vi.mocked(useEnvironmentScope).mockImplementation(function useTestScope() {
    return useAtomValue(filesystemRead);
  });
  vi.mocked(codeAgentChatShare.permissionAtom).mockReturnValue(Atom.make(false));
  const view = (enabled: boolean) => (
    <AppAtomRegistryProvider>
      <TimelineRowCtx
        value={
          {
            threadRef,
            knowledgeReceiptBatches: enabled ? batches : undefined,
          } as TimelineRowSharedState
        }
      >
        <ChatKnowledgeReceipts messageId={first} />
        <ChatKnowledgeReceipts messageId={second} />
      </TimelineRowCtx>
    </AppAtomRegistryProvider>
  );
  await using screen = await render(view(false));
  expect(codeAgentChatReceipts).not.toHaveBeenCalled();
  await screen.rerender(view(true));
  await expect
    .element(screen.getByRole("button", { name: /Draft for Billing/ }))
    .not.toBeInTheDocument();
  expect(codeAgentCaptureVersion).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: /Published to Billing/ }).click();
  expect(codeAgentCaptureVersion).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: { projectId: "p", proposalId: "old-release" },
  });
  await expect.element(screen.getByText("Use the reviewed date.")).toBeVisible();
  expect(
    vi
      .mocked(codeAgentChatReceipts)
      .mock.calls.every(([target]) => target.input.messageIds === batches.get(first)),
  ).toBe(true);
  await act(() => appAtomRegistry.set(filesystemRead, false));
  await expect
    .element(screen.getByRole("button", { name: /Published to Billing/ }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("Use the reviewed date.")).not.toBeInTheDocument();
});
