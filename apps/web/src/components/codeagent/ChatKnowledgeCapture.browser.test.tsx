import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type CodeAgentChatSelection,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { page } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { codeAgentChatShare, codeAgentChatSource } from "../../state/codeAgent";
import { AssistantTimelineRow } from "../chat/TimelineAssistantRows";
import { TimelineRowCtx, type TimelineRowSharedState } from "../chat/timelineRowContext";

const { share } = vi.hoisted(() => ({ share: vi.fn() }));
vi.mock(import("../../state/codeAgent"), () => ({
  codeAgentChatSource: vi.fn(),
  codeAgentChatShare: { permissionAtom: vi.fn() } as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: { environment: { capabilities: { codeAgentCapture: true } } },
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({ useAtomCommand: (() => share) as never }));
vi.mock(import("./KnowledgeCaptureWorkbench"), () => ({
  KnowledgeCaptureEntry: ({ draftId, initiallyOpen }) =>
    initiallyOpen ? <p data-testid="opened-draft">{draftId}</p> : <></>,
}));

it("opens an earlier assistant reply, shares only the chosen occurrence, and reopens its existing capture", async () => {
  const text = "Internal note. Check the ID. Repeated: Check the ID.";
  const excerpt = "Check the ID.";
  const source: CodeAgentChatSelection = {
    text,
    start: 0,
    length: text.length,
    sourceHash: "a".repeat(64),
    suggestedProjectId: null,
    projects: [
      { id: "east", name: "East" },
      { id: "west", name: "West" },
    ],
    captures: [
      {
        projectId: "east",
        draftId: "existing",
        start: text.indexOf(excerpt),
        end: text.indexOf(excerpt) + excerpt.length,
      },
    ],
  };
  const env = EnvironmentId.make("local"),
    thread = ThreadId.make("private");
  vi.mocked(codeAgentChatSource).mockReturnValue(Atom.make(AsyncResult.success(source)));
  vi.mocked(codeAgentChatShare.permissionAtom).mockReturnValue(Atom.make(true));
  share.mockResolvedValue({ _tag: "Success", value: { id: "fresh" } });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <TimelineRowCtx
        value={
          {
            threadRef: { environmentId: env, threadId: thread },
            listRef: { current: null },
            markdownCwd: null,
            skills: [],
          } as unknown as TimelineRowSharedState
        }
      >
        <AssistantTimelineRow
          row={{
            kind: "message",
            id: "entry-message",
            createdAt: "2026-12-09",
            message: {
              id: MessageId.make("message"),
              role: "assistant",
              text,
              runId: null,
              streaming: false,
              createdAt: "2026-12-09",
              updatedAt: "2026-12-09",
            },
            showAssistantMeta: false,
            showAssistantCopyButton: false,
            assistantCopyStreaming: false,
            suppressEmptyResponse: false,
            revertTurnCount: undefined,
          }}
        />
      </TimelineRowCtx>
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Capture as project knowledge" }).click();
  const field = page.getByRole("textbox", { name: "Excerpt to share" });
  const target = page.getByRole("combobox", { name: "Choose a project" });
  await field.fill("Never said.");
  const submit = page.getByRole("button", { name: "Share excerpt and review draft" });
  await expect.element(submit).toBeDisabled();
  await field.fill(excerpt);
  await target.click();
  await page.getByRole("option", { name: "West" }).click();
  await page
    .getByRole("textbox", { name: "Source visible to project members" })
    .fill("Confirmed rule");
  await expect.element(submit).toBeDisabled();
  await page.getByRole("combobox", { name: "Choose an occurrence" }).click();
  await page
    .getByRole("option", { name: String(text.lastIndexOf(excerpt) + 1), exact: true })
    .click();
  await submit.click();
  await expect.element(screen.getByTestId("opened-draft")).toHaveTextContent("fresh");
  expect(share).toHaveBeenCalledExactlyOnceWith({
    environmentId: env,
    input: {
      threadId: thread,
      messageId: "message",
      projectId: "west",
      start: text.lastIndexOf(excerpt),
      sourceHash: source.sourceHash,
      excerpt,
      publicSource: "Confirmed rule",
    },
  });
  await screen.getByRole("button", { name: "Capture as project knowledge" }).click();
  await field.fill(excerpt);
  await target.click();
  await page.getByRole("option", { name: "East" }).click();
  await page.getByRole("combobox", { name: "Choose an occurrence" }).click();
  await page.getByRole("option", { name: String(text.indexOf(excerpt) + 1), exact: true }).click();
  await page.getByRole("button", { name: "Open existing draft" }).click();
  await expect.element(screen.getByTestId("opened-draft")).toHaveTextContent("existing");
  expect(share).toHaveBeenCalledTimes(1);
});
