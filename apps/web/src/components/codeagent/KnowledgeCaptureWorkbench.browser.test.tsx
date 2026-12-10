import {
  EnvironmentId,
  capturePreviewBody,
  type CodeAgentCaptureCommand,
  type CodeAgentCaptureDraft,
  type CodeAgentCaptureVersion,
  type CodeAgentKnowledgeState,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  codeAgentAcceptanceRead,
  codeAgentValidationList,
  codeAgentCaptureList,
  codeAgentCaptureGet,
  codeAgentCaptureReceipt,
  codeAgentCaptureVersion,
  codeAgentCaptureWrite,
  codeAgentKnowledgeRead,
  codeAgentKnowledgePublished,
} from "../../state/codeAgent";
import { AcceptanceWorkbench } from "./AcceptanceWorkbench";
import {
  KnowledgeCaptureAuthorSuggestions,
  KnowledgeCaptureEntry,
  KnowledgeCaptureInbox,
} from "./KnowledgeCaptureWorkbench";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock(import("../../state/codeAgent"), () => ({
  codeAgentAcceptanceRead: vi.fn(),
  codeAgentAcceptanceWrite: {} as never,
  codeAgentValidationList: vi.fn(),
  codeAgentCaptureList: vi.fn(),
  codeAgentCaptureGet: vi.fn(),
  codeAgentCaptureReceipt: vi.fn(),
  codeAgentCaptureVersion: vi.fn(),
  codeAgentKnowledgeRead: vi.fn(),
  codeAgentKnowledgePublished: vi.fn(),
  codeAgentCaptureWrite: { permissionAtom: vi.fn() } as never,
  codeAgentCaptureAuthor: {} as never,
  codeAgentChatExcerpt: vi.fn(),
}));
vi.mock(import("./KnowledgeCaptureAssist"), () => ({ KnowledgeCaptureAssist: () => null }));
vi.mock(import("../../state/session"), () => ({ useEnvironmentSessionId: () => "owner" }));
vi.mock(import("../../state/use-atom-command"), () => ({ useAtomCommand: (() => send) as never }));

const environmentId = EnvironmentId.make("capture-host");
const initialContent = {
  title: "Receipt signoff",
  body: "",
  source: "Acceptance R-27",
  category: "acceptance-rule" as const,
  applicability: "On receipt",
  decisionUse: "Accept or return",
};
const source = {
  kind: "acceptance" as const,
  summary: "Recorded acceptance run",
  condition: "Both numbers are missing",
  actual: "Returned",
};
const base: CodeAgentCaptureVersion = {
  key: "signoff",
  proposalId: "actual-v2",
  title: "Original decision",
  version: 2,
  approvedBy: null,
  approvedAt: null,
  requiredCommit: null,
  content: { kind: "knowledge", body: "Read the state first.", source: "Acceptance rules" },
};
const emptyVault: CodeAgentKnowledgeState = {
  configuredPath: null,
  rootPath: null,
  status: "waiting-for-project-directory",
  detail: null,
  lastSyncedAt: null,
  bindingCandidates: [],
  revisions: [],
  available: [],
};
function setup(id: string) {
  const draft: CodeAgentCaptureDraft = {
    id,
    projectId: "project",
    source,
    content: initialContent,
    revision: 1,
    status: "incomplete",
    reviewedHash: "1".repeat(64),
    key: base.key,
    baseVersion: base.version,
    base,
    previewBody: "",
    targetStale: false,
    release: null,
    writeback: "none",
  };
  const value = Atom.make(AsyncResult.success<CodeAgentCaptureDraft>(draft));
  vi.mocked(codeAgentCaptureGet).mockReturnValue(Atom.make((get) => get(value)));
  vi.mocked(codeAgentCaptureList).mockReturnValue(
    Atom.make(AsyncResult.success({ items: [draft], nextCursor: null })),
  );
  vi.mocked(codeAgentCaptureReceipt).mockReturnValue(Atom.make(AsyncResult.success(null)));
  vi.mocked(codeAgentCaptureWrite.permissionAtom).mockReturnValue(Atom.make(true));
  vi.mocked(codeAgentKnowledgeRead).mockReturnValue(Atom.make(AsyncResult.success(emptyVault)));
  vi.mocked(codeAgentKnowledgePublished).mockReturnValue(
    Atom.make(AsyncResult.success(emptyVault)),
  );
  send.mockReset();
  return {
    draft,
    writeDraft: (next: CodeAgentCaptureDraft) =>
      appAtomRegistry.set(value, AsyncResult.success(next)),
  };
}

it("recovers an interrupted approval from its receipt, reads the pinned version and returns focus", async () => {
  const { draft, writeDraft } = setup("accepted");
  const approved: CodeAgentCaptureVersion = {
    ...base,
    proposalId: "pinned-v3",
    version: 3,
    title: "Receipt signoff",
    approvedBy: "Owner",
    approvedAt: 1720000000000,
    content: {
      kind: "knowledge",
      body: "Final decision",
      source: "Acceptance R-27",
      capture: {
        category: "acceptance-rule",
        applicability: "On receipt",
        decisionUse: "Accept or return",
      },
    },
  };
  const newHash = "2".repeat(64);
  let saved = draft;
  send.mockImplementation(async ({ input }: { input: CodeAgentCaptureCommand }) => {
    if (input.action === "edit") {
      saved = {
        ...draft,
        content: input.content,
        revision: 2,
        status: "review",
        reviewedHash: newHash,
        previewBody: capturePreviewBody(source, input.content, base),
      };
      writeDraft(saved);
      return { _tag: "Success", value: saved };
    }
    expect(input).toMatchObject({
      action: "approve",
      expectedRevision: 2,
      reviewedHash: newHash,
      confirm: true,
    });
    const release = { ...approved, content: { ...approved.content, body: saved.previewBody } };
    const published = {
      ...saved,
      status: "published" as const,
      revision: 3,
      writeback: "pending" as const,
      release,
    };
    vi.mocked(codeAgentCaptureVersion).mockReturnValue(Atom.make(AsyncResult.success(release)));
    writeDraft(published);
    vi.mocked(codeAgentCaptureReceipt).mockImplementation(({ input: query }) => {
      expect(query).toEqual({ projectId: "project", commandId: input.commandId });
      return Atom.make(AsyncResult.success(published));
    });
    return { _tag: "Failure", cause: Cause.fail(new Error("Response interrupted")) };
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <KnowledgeCaptureEntry environmentId={environmentId} projectId="project" draftId={draft.id} />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Complete draft" }).click();
  const dialog = page.getByRole("dialog");
  const publish = dialog.getByRole("button", { name: "Approve and publish v3" });
  await expect.element(publish).toBeDisabled();
  await dialog
    .getByRole("textbox", { name: "Expected action for this case" })
    .fill("Supply the missing numbers");
  const confirm = dialog.getByRole("checkbox");
  await confirm.click();
  await expect.element(publish).toBeEnabled();
  await dialog
    .getByRole("textbox", { name: "Expected action for this case" })
    .fill("Return for clarification");
  await expect.element(confirm).not.toBeChecked();
  await expect.element(publish).toBeDisabled();
  await confirm.click();
  await publish.click();
  const reopen = screen.getByRole("button", { name: "View approved version" });
  await expect.element(reopen).toHaveFocus();
  await expect.element(screen.getByRole("button", { name: "Retry file writeback" })).toBeVisible();
  await reopen.click();
  await expect.element(dialog.getByText(/动作：Return for clarification/)).toBeVisible();
  await expect.element(dialog.getByText("Accept or return", { exact: true })).toBeVisible();
  expect(codeAgentCaptureVersion).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: "project", proposalId: "pinned-v3" },
  });
  await userEvent.keyboard("{Escape}");
  await expect.element(reopen).toHaveFocus();
});

it("opens from a receipt, distinguishes target card titles and returns focus to the receipt", async () => {
  const { draft } = setup("from-chat");
  const target = {
    scope: "project" as const,
    key: "a".repeat(64),
    version: 2,
    title: "Receipt rule",
    path: null,
    requiredCommit: null,
    content: { kind: "knowledge" as const, body: "Check the two identifiers.", source: "Audit" },
  };
  vi.mocked(codeAgentKnowledgePublished).mockReturnValue(
    Atom.make(
      AsyncResult.success({
        ...emptyVault,
        available: [
          target,
          { ...target, key: "b".repeat(64) },
          {
            ...target,
            key: "previous",
            title: "",
            content: { ...target.content, body: "# Prior rule" },
          },
        ],
      }),
    ),
  );
  function Receipt() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>Receipt</button>
        {open && (
          <KnowledgeCaptureEntry
            environmentId={environmentId}
            projectId="project"
            draftId={draft.id}
            onClose={() => setOpen(false)}
          />
        )}
      </>
    );
  }
  await using screen = await render(
    <AppAtomRegistryProvider>
      <Receipt />
    </AppAtomRegistryProvider>,
  );
  const receipt = screen.getByRole("button", { name: "Receipt", exact: true });
  await receipt.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Match an existing card").click();
  await dialog.getByRole("combobox", { name: "Target knowledge card" }).click();
  await expect.element(page.getByRole("option", { name: "Prior rule · v2" })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "Receipt rule · v2 · bbbbbbbb" }))
    .toBeVisible();
  await page.getByRole("option", { name: "Receipt rule · v2 · aaaaaaaa" }).click();
  await expect.element(dialog.getByText(target.key, { exact: true })).toBeVisible();
  expect(screen.container.querySelector("li")).toBeNull();
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  await expect.element(receipt).toHaveFocus();
});

it("recovers local edits on remount and requires an explicit comparison after a concurrent host edit", async () => {
  const { draft, writeDraft } = setup("concurrent");
  const component = () => (
    <AppAtomRegistryProvider>
      <KnowledgeCaptureEntry environmentId={environmentId} projectId="project" draftId={draft.id} />
    </AppAtomRegistryProvider>
  );
  {
    await using first = await render(component());
    await first.getByRole("button", { name: "Complete draft" }).click();
    await page
      .getByRole("textbox", { name: "Expected action for this case" })
      .fill("Hold delivery");
  }
  writeDraft({
    ...draft,
    revision: 2,
    content: { ...draft.content, title: "Another owner's correction" },
  });
  await using second = await render(component());
  await second.getByRole("button", { name: "Complete draft" }).click();
  const dialog = page.getByRole("dialog"),
    action = dialog.getByRole("textbox", { name: "Expected action for this case" });
  await expect.element(action).toHaveValue("Hold delivery");
  await expect
    .element(dialog.getByRole("heading", { name: "Updated draft on host" }))
    .toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Save for later" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Keep my edits against this revision" }).click();
  await expect.element(action).toHaveValue("Hold delivery");
  send.mockImplementation(async ({ input }: { input: CodeAgentCaptureCommand }) => {
    expect(input).toMatchObject({
      action: "edit",
      expectedRevision: 2,
      content: { expectedAction: "Hold delivery", title: "Another owner's correction" },
    });
    return {
      _tag: "Success",
      value: {
        ...draft,
        revision: 3,
        content: input.action === "edit" ? input.content : draft.content,
      },
    };
  });
  await dialog.getByRole("button", { name: "Save for later" }).click();
  await expect.element(second.getByRole("button", { name: "Complete draft" })).toHaveFocus();
});

it("keeps local edits when a different device publishes first and hides an unavailable publication after rebinding", async () => {
  const { draft, writeDraft } = setup("handled-remotely");
  const published = {
    ...draft,
    revision: 2,
    status: "published" as const,
    release: base,
    writeback: "written" as const,
  };
  vi.mocked(codeAgentCaptureVersion).mockReturnValue(Atom.make(AsyncResult.success(base)));
  send.mockImplementation(async () => {
    writeDraft(published);
    return { _tag: "Failure", cause: Cause.fail(new Error("The draft was already published")) };
  });
  const component = (initiallyOpen = false) => (
    <AppAtomRegistryProvider>
      <KnowledgeCaptureEntry
        key={String(initiallyOpen)}
        environmentId={environmentId}
        projectId="project"
        draftId={draft.id}
        initiallyOpen={initiallyOpen}
      />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(component());
  await screen.getByRole("button", { name: "Complete draft" }).click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByRole("textbox", { name: "Expected action for this case" })
    .fill("Keep this correction locally.");
  await dialog.getByRole("button", { name: "Save for later" }).click();
  await expect
    .element(dialog.getByRole("heading", { name: "This draft was handled on another device." }))
    .toBeVisible();
  const local = dialog.getByRole("textbox", { name: "Unsaved changes" });
  const localText = "Expected action for this case\nKeep this correction locally.";
  await expect.element(local).toHaveValue(localText);
  await screen.rerender(component(true));
  await expect.element(local).toHaveValue(localText);
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  try {
    await dialog.getByRole("button", { name: "Copy", exact: true }).click();
    expect(copy).toHaveBeenCalledWith(localText);
  } finally {
    copy.mockRestore();
  }
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  await expect.element(dialog.getByText("Discard local edits?")).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.getByRole("button", { name: "Discard local edits", exact: true }).click();
  await expect.element(dialog.getByText(base.content.body)).toBeVisible();
  writeDraft({
    ...published,
    writeback: "unavailable",
    release: null,
    source: { ...source, summary: "" },
    content: { ...initialContent, title: "" },
  });
  await expect
    .element(dialog.getByText("Switch back to that project to view this receipt."))
    .toBeVisible();
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  await expect
    .element(screen.getByText("Published in the original knowledge project"))
    .toBeVisible();
  await expect.element(screen.getByText("Waiting for file writeback")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  expect(send).toHaveBeenCalledTimes(1);
});

it("pages through summaries and requests the full draft only when its row opens", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(360, 740);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const { draft } = setup("first-row");
  const later = {
    ...draft,
    id: "later-row",
    content: { ...draft.content, title: "Second page decision" },
  };
  const firstPage = Atom.make(AsyncResult.success({ items: [draft], nextCursor: "next-page" }));
  const secondPage = Atom.make(AsyncResult.success({ items: [later], nextCursor: null }));
  vi.mocked(codeAgentCaptureGet)
    .mockClear()
    .mockReturnValue(Atom.make(AsyncResult.success(later)));
  vi.mocked(codeAgentCaptureList).mockImplementation(({ input }) =>
    input.after === undefined ? firstPage : secondPage,
  );
  await using screen = await render(
    <AppAtomRegistryProvider>
      <KnowledgeCaptureInbox environmentId={environmentId} projectId="project" />
    </AppAtomRegistryProvider>,
    { locale: "zh" },
  );
  await screen.getByRole("button", { name: "下一页" }).click();
  await expect.element(screen.getByText("Second page decision", { exact: true })).toBeVisible();
  expect(codeAgentCaptureGet).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "继续补充" }).click();
  await expect
    .element(page.getByRole("dialog").getByRole("textbox", { name: "知识卡标题" }))
    .toHaveValue("Second page decision");
  const dialog = page.getByRole("dialog");
  expect(dialog.element().clientWidth).toBeGreaterThanOrEqual(window.innerWidth - 2);
  expect(
    dialog.element().querySelector("footer")?.getBoundingClientRect().bottom,
  ).toBeLessThanOrEqual(window.innerHeight + 1);
  expect(codeAgentCaptureGet).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: "project", draftId: "later-row" },
  });
  await page.getByRole("button", { name: "返回", exact: true }).click();
  await screen.getByRole("button", { name: "上一页" }).click();
  await expect.element(screen.getByText("Receipt signoff", { exact: true })).toBeVisible();
});

it("opens the selected candidate suggestion and preserves its author and commit", async () => {
  const { draft, writeDraft } = setup("author-entry");
  const sha = "a".repeat(40);
  const suggestions = ["First suggestion", "Second suggestion"].map((body) => ({
    body,
    capture: {
      category: "business-rule" as const,
      applicability: "Archive",
      decisionUse: "Name the folder",
    },
  }));
  const authorDraft: CodeAgentCaptureDraft = {
    ...draft,
    source: {
      kind: "author",
      requestId: "request",
      attemptId: "attempt",
      commit: sha,
      suggestionIndex: 1,
      summary: "Archive decision from author",
    },
    content: { ...initialContent, title: suggestions[1]!.body },
  };
  vi.mocked(codeAgentCaptureList).mockReturnValue(
    Atom.make(AsyncResult.success({ items: [], nextCursor: null })),
  );
  send.mockImplementation(async () => {
    writeDraft(authorDraft);
    return { _tag: "Success", value: authorDraft };
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <KnowledgeCaptureAuthorSuggestions
        environmentId={environmentId}
        projectId="project"
        requestId="request"
        attemptId="attempt"
        candidate={{
          repositoryId: "repo",
          repositoryVersion: 1,
          worktree: "/fixture",
          baseBranch: "main",
          baseSha: "b".repeat(40),
          branch: "feature",
          sha,
          summary: "Archive",
          checks: [],
          knowledgeSuggestions: suggestions,
        }}
      />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Draft from suggestion" }).nth(1).click();
  expect(send).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: "project", requestId: "request", attemptId: "attempt", suggestionIndex: 1 },
  });
  const dialog = page.getByRole("dialog");
  await expect
    .element(dialog.getByText("Archive decision from author", { exact: true }).first())
    .toBeVisible();
  const requireCommit = dialog.getByRole("checkbox");
  await requireCommit.click();
  await expect.element(requireCommit).toBeChecked();
  await requireCommit.click();
  await expect.element(requireCommit).not.toBeChecked();
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Complete draft" })).toHaveFocus();
  expect(send).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Draft from suggestion" }).elements()).toHaveLength(1);
});

it("shows a locally edited publication above the collapsed handled group after reopening the inbox", async () => {
  const { draft } = setup("inbox-recovery");
  {
    await using _editor = await render(
      <AppAtomRegistryProvider>
        <KnowledgeCaptureEntry
          environmentId={environmentId}
          projectId="project"
          draftId={draft.id}
          initiallyOpen
        />
      </AppAtomRegistryProvider>,
    );
    await page
      .getByRole("dialog")
      .getByRole("textbox", { name: "Card title" })
      .fill("A local correction");
  }
  const published = {
    ...draft,
    revision: 2,
    status: "published" as const,
    release: base,
    writeback: "written" as const,
  };
  vi.mocked(codeAgentCaptureGet).mockReturnValue(Atom.make(AsyncResult.success(published)));
  vi.mocked(codeAgentCaptureVersion).mockReturnValue(Atom.make(AsyncResult.success(base)));
  vi.mocked(codeAgentCaptureList).mockReturnValue(
    Atom.make(
      AsyncResult.success({
        items: [published, { ...published, id: "handled-other" }],
        nextCursor: null,
      }),
    ),
  );
  await using inbox = await render(
    <AppAtomRegistryProvider>
      <KnowledgeCaptureInbox environmentId={environmentId} projectId="project" />
    </AppAtomRegistryProvider>,
  );
  await expect.element(inbox.getByRole("heading", { name: "Unsaved changes · 1" })).toBeVisible();
  expect(inbox.container.querySelector("details")?.open).toBe(false);
  await inbox.getByRole("button", { name: "Review changes" }).click();
  const dialog = page.getByRole("dialog");
  await expect
    .element(dialog.getByRole("textbox", { name: "Unsaved changes" }))
    .toHaveValue("Card title\nA local correction");
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  await dialog.getByRole("button", { name: "Discard local edits", exact: true }).click();
  await expect
    .element(inbox.getByRole("button", { name: "Review changes" }))
    .not.toBeInTheDocument();
  await expect
    .element(inbox.getByRole("button", { name: "View approved version" }).first())
    .toHaveFocus();
  expect(send).not.toHaveBeenCalled();
});

it("returns to the linked draft when a receipt finding was already edited", async () => {
  const { draft } = setup("existing-receipt-draft");
  const sha = "a".repeat(40);
  const hash = "b".repeat(64);
  const criterion = { kind: "application" as const, profileSha256: hash };
  const receipt = {
    id: "receipt-1",
    requestId: "request",
    routeVersion: 1,
    candidateSha: sha,
    round: 1,
    criterion,
    startedAt: 1,
    completedAt: 2,
    status: "recorded" as const,
    reason: null,
    observedStart: null,
    observedEnd: null,
    before: null,
    after: null,
    samePage: null,
    imageSha: null,
  };
  vi.mocked(codeAgentValidationList).mockReturnValue(Atom.make(AsyncResult.success([receipt])));
  vi.mocked(codeAgentAcceptanceRead).mockReturnValue(
    Atom.make(
      AsyncResult.success({
        requestId: "request",
        baselineId: "baseline",
        repository: "repo",
        reportHash: hash,
        validRounds: 0,
        blockers: [],
        decision: null,
        plan: {
          routeVersion: 1,
          candidateSha: sha,
          basis: "Receipt check",
          conditions: [criterion],
          targetRounds: 2,
        },
        rounds: [
          {
            id: "round-1",
            number: 1,
            status: "failed" as const,
            receiptIds: [receipt.id],
            blockers: [],
          },
        ],
        captureDrafts: [{ receiptId: receipt.id, draftId: draft.id }],
      }),
    ),
  );
  send.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new Error("Open the existing draft linked to this receipt.")),
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <AcceptanceWorkbench
        env={environmentId}
        projectId="project"
        requestId="request"
        routeVersion={1}
        disabled={false}
        captureSupported
        candidate={{
          repositoryId: "repo",
          repositoryVersion: 1,
          worktree: "/fixture",
          baseBranch: "main",
          baseSha: sha,
          branch: "feature",
          sha,
          summary: "Receipt check",
          checks: [],
        }}
      />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Round 1 · failed" }).click();
  await screen.getByText("Draft project knowledge from this receipt").click();
  await screen
    .getByRole("textbox", { name: "Input or situation in this finding" })
    .fill("Both numbers are missing");
  await screen
    .getByRole("textbox", { name: "Expected business action (optional)" })
    .fill("Request the missing number");
  await screen.getByRole("button", { name: "Create or find knowledge draft" }).click();
  expect(send).toHaveBeenCalledWith({
    environmentId,
    input: expect.objectContaining({
      action: "capture-receipt",
      requestId: "request",
      baselineId: "baseline",
      reportHash: hash,
      finding: {
        roundId: "round-1",
        receiptId: receipt.id,
        condition: "Both numbers are missing",
        expectedAction: "Request the missing number",
      },
    }),
  });
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Open the existing draft linked to this receipt.");
  await screen.getByRole("button", { name: "Complete draft" }).click();
  await expect
    .element(page.getByRole("dialog").getByRole("textbox", { name: "Card title" }))
    .toHaveValue(draft.content.title);
  expect(codeAgentCaptureGet).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: "project", draftId: draft.id },
  });
});
