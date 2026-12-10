import {
  EnvironmentId,
  type CodeAgentCaptureDraft,
  type CodeAgentKnowledgePublished,
  type CodeAgentCaptureAssistResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import {
  codeAgentCaptureAssistRead,
  codeAgentCaptureAssistRun,
  codeAgentKnowledgePublished,
} from "../../state/codeAgent";
import { KnowledgeCaptureAssist } from "./KnowledgeCaptureAssist";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock(import("../../state/codeAgent"), () => ({
  codeAgentCaptureAssistRead: vi.fn(),
  codeAgentKnowledgePublished: vi.fn(),
  codeAgentCaptureAssistRun: { permissionAtom: vi.fn() } as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: { environment: { capabilities: { codeAgentCaptureAssist: true } } },
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({ useAtomCommand: (() => send) as never }));
it("keeps unsaved edits out of model input and only sends explicit approved references", async () => {
  const env = EnvironmentId.make("review-host"),
    reviewedHash = "a".repeat(64);
  const draft: CodeAgentCaptureDraft = {
    id: "draft",
    projectId: "project",
    source: { kind: "document", summary: "Verified design" },
    content: {
      title: "Numbers",
      body: "Check numbers",
      source: "Design",
      category: "business-rule",
      applicability: "On receipt",
      decisionUse: "Decide action",
    },
    revision: 2,
    status: "review",
    reviewedHash,
    key: "receipt",
    baseVersion: 0,
    base: null,
    targetStale: false,
    previewBody: "Check numbers",
    release: null,
    writeback: "none",
  };
  const history: CodeAgentCaptureAssistResult[] = [
    {
      id: "prior",
      startedAt: 12,
      reviewedHash: "b".repeat(64),
      stale: true,
      status: "completed",
      references: [],
      model: "selected/model",
      advice: {
        disposition: "new",
        rationale: "Earlier review",
        suggestedBody: "",
        references: [],
        example: "Earlier case",
      },
    },
  ];
  vi.mocked(codeAgentCaptureAssistRead).mockReturnValue(
    Atom.make(() => AsyncResult.success<ReadonlyArray<CodeAgentCaptureAssistResult>>([...history])),
  );
  const available = (version: number): CodeAgentKnowledgePublished => ({
    rootPath: null,
    status: "ready",
    available: [
      {
        key: "current",
        title: "Approved signoff rule",
        scope: "project",
        version,
        path: null,
        requiredCommit: null,
        content: { kind: "knowledge", body: "Prior rule", source: "Plan" },
      },
    ],
  });
  const cards = Atom.make(AsyncResult.success(available(2)));
  vi.mocked(codeAgentKnowledgePublished).mockReturnValue(cards);
  vi.mocked(codeAgentCaptureAssistRun.permissionAtom).mockReturnValue(Atom.make(true));
  const completion: CodeAgentCaptureAssistResult = {
    id: "advice",
    startedAt: 1000,
    reviewedHash,
    model: "selected/model",
    references: [{ key: "current", version: 2 }],
    status: "completed",
    stale: false,
    advice: {
      disposition: "covered",
      rationale: "Both documents use the same rule.",
      suggestedBody: "",
      example: "A matching receipt passes.",
      references: [{ key: "current", version: 2 }],
    },
  };
  send.mockReset().mockImplementation(async () => {
    history.unshift(completion);
    return { _tag: "Success", value: completion };
  });
  const view = (dirty: boolean) => (
    <AppAtomRegistryProvider>
      <KnowledgeCaptureAssist environmentId={env} draft={draft} dirty={dirty} />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(view(true));
  expect(vi.mocked(codeAgentCaptureAssistRead)).not.toHaveBeenCalled();
  await screen.getByText("Ask for a knowledge review").click();
  const start = screen.getByRole("button", { name: "Review selected evidence" });
  await expect.element(start).toBeDisabled();
  await screen.rerender(view(false));
  await screen.getByRole("checkbox", { name: "Approved signoff rule · v2" }).click();
  await start.click();
  expect(send).toHaveBeenCalledExactlyOnceWith({
    environmentId: env,
    input: {
      projectId: "project",
      draftId: "draft",
      reviewedHash,
      references: [{ key: "current", version: 2 }],
      retry: false,
    },
  });
  await expect.element(screen.getByText("Both documents use the same rule.")).toBeVisible();
  await expect.element(screen.getByText("Covered by approved knowledge")).toBeVisible();
  await screen.getByRole("checkbox", { name: "Approved signoff rule · v2" }).click();
  await expect
    .element(screen.getByText(/different selection of cards.*Approved signoff rule · v2/))
    .toBeVisible();
  await screen.getByRole("checkbox", { name: "Approved signoff rule · v2" }).click();
  await expect.element(screen.getByText(/different selection of cards/)).not.toBeInTheDocument();
  await act(() => appAtomRegistry.set(cards, AsyncResult.success(available(3))));
  const currentVersion = screen.getByRole("checkbox", { name: "Approved signoff rule · v3" });
  await expect.element(currentVersion).not.toBeChecked();
  await expect.element(start).toBeDisabled();
  await currentVersion.click();
  await expect.element(start).toBeEnabled();
  await expect
    .element(screen.getByText(/different selection of cards.*current · v2/))
    .toBeVisible();
  expect(send).toHaveBeenCalledTimes(1);
  expect(screen.container.querySelector('option[value="prior"]')?.textContent).toContain(
    "Outdated evidence",
  );
  await screen.getByRole("combobox", { name: "Review history" }).selectOptions("prior");
  await expect.element(screen.getByText("Earlier review")).toBeVisible();
  await expect.element(screen.getByText(/Use this result for comparison only/)).toBeVisible();
});
