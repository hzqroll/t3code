import type {
  CodeAgentCandidate,
  CodeAgentGovernanceState,
  CodeAgentValidationReceipt,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { GovernanceAssets } from "./GovernanceWorkbench";

const sha = "a".repeat(40);
const hash = "b".repeat(64);
const requestId = "request-one";
const routeVersion = 2;
const emptyState: CodeAgentGovernanceState = {
  documents: [],
  questions: [],
  proposals: [],
  comparisons: [],
  candidates: [],
  checkedCandidateSha: null,
  applicability: [],
  generation: 0,
  confirmations: [],
  snapshot: [],
  uses: [],
};

it("uses evidence from the current route and keeps draft inputs while changing scope", async () => {
  const suggestion = {
    body: "Reconcile the payment before retrying fulfillment.",
    capture: {
      category: "business-rule",
      decisionUse: "Decide whether to retry fulfillment.",
      applicability: "Payment has succeeded and fulfillment has timed out.",
      reviewWhen: "The fulfillment event gains a new idempotency key.",
    },
  } as const;
  const candidate: CodeAgentCandidate = {
    repositoryId: "orders",
    repositoryVersion: 1,
    worktree: "/orders",
    baseBranch: "main",
    baseSha: sha,
    branch: "feature",
    sha,
    summary: "Add fulfillment reconciliation",
    checks: [],
    knowledgeSuggestions: [suggestion],
  };
  const secondSuggestion = { ...suggestion, body: "Check for a duplicate in the ledger." };
  const ledger = {
    ...candidate,
    repositoryId: "ledger",
    worktree: "/ledger",
    knowledgeSuggestions: [secondSuggestion],
  };
  const receipt: CodeAgentValidationReceipt = {
    id: "recorded-pass",
    requestId,
    routeVersion,
    candidateSha: sha,
    round: 3,
    criterion: { kind: "application", profileSha256: hash },
    startedAt: 1,
    completedAt: 2,
    status: "recorded",
    reason: null,
    observedStart: null,
    observedEnd: null,
    before: null,
    after: null,
    samePage: null,
    imageSha: null,
  };
  const send = vi.fn();
  await using screen = await render(
    <GovernanceAssets
      state={{
        ...emptyState,
        documents: [
          {
            stage: "requirement",
            revision: 2,
            bodyHash: hash,
            parentRequirement: null,
            body: "The fulfillment flow needs a retry rule.",
            decision: "approve",
            note: null,
          },
          {
            stage: "design",
            revision: 1,
            bodyHash: hash,
            parentRequirement: 2,
            body: "Proposed change still under review.",
            decision: null,
            note: null,
          },
        ],
      }}
      send={send}
      requestId={requestId}
      routeVersion={routeVersion}
      receipts={[
        receipt,
        { ...receipt, id: "older-route", routeVersion: 1 },
        { ...receipt, id: "failed-attempt", status: "diagnostic", reason: "script-failed" },
      ]}
      outcomes={[
        { routeVersion, result: { outcome: "candidate", candidate } },
        { routeVersion, result: { outcome: "candidate", candidate: ledger } },
        {
          routeVersion: 1,
          result: { outcome: "candidate", candidate: { ...ledger, repositoryId: "archived" } },
        },
      ]}
      onCandidateChange={() => {}}
    />,
  );
  await screen.getByText("Knowledge, regression cases and verification policies").click();
  const form = screen.getByRole("form", { name: "Propose an asset revision" });
  const scope = form.getByRole("combobox", { name: "Scope", exact: true });
  const category = form.getByRole("combobox", { name: "Knowledge category", exact: true });
  const evidence = form.getByRole("combobox", { name: "Draft from evidence", exact: true });
  const source = form.getByRole("textbox", { name: "Source and revision" });
  const body = form.getByRole("textbox", { name: "Reusable guidance" });
  const key = form.getByRole("textbox", { name: "Stable asset key" });
  const decisionUse = form.getByRole("textbox", { name: "Decision this informs" });
  const applicability = form.getByRole("textbox", { name: "Applies when" });

  await key.fill("retry-fulfillment");
  await body.fill("Draft guidance");
  await decisionUse.fill("Decide whether to retry.");
  await applicability.fill("The service timed out.");
  await category.selectOptions("operations");
  await expect
    .element(evidence.getByRole("option", { name: /older-route|failed-attempt|technical design/ }))
    .not.toBeInTheDocument();
  await evidence.selectOptions("requirement@2");
  await form.getByRole("button", { name: "Use selected source" }).click();
  await expect
    .element(source)
    .toHaveValue(`request:${requestId}/route@2 · requirement@2 · sha256:${hash}`);
  await evidence.selectOptions("execution:recorded-pass");
  await form.getByRole("button", { name: "Use selected source" }).click();
  await expect
    .element(source)
    .toHaveValue(
      `request:${requestId}/route@2 · execution:recorded-pass · round:3 · candidate:${sha}`,
    );

  await scope.selectOptions("global");
  await expect.element(category).toHaveValue("");
  await expect
    .element(category.getByRole("option", { name: "Project operations" }))
    .not.toBeInTheDocument();
  await form.getByRole("button", { name: "Propose revision" }).click();
  expect(send).not.toHaveBeenCalled();
  await expect.element(body).toHaveValue("Draft guidance");
  await scope.selectOptions("project");
  await expect.element(category).toHaveValue("operations");

  await expect
    .element(evidence.getByRole("option", { name: /Author suggestion.*archived/ }))
    .not.toBeInTheDocument();
  await evidence.selectOptions(`author-suggestion:ledger:${sha}:1`);
  await form.getByRole("button", { name: "Draft from author suggestion" }).click();
  await expect.element(body).toHaveValue(secondSuggestion.body);
  await expect
    .element(source)
    .toHaveValue(
      `request:${requestId}/route@2 · repository:ledger · candidate:${sha} · knowledge-suggestion@1`,
    );
  await evidence.selectOptions(`author-suggestion:orders:${sha}:1`);
  await expect.element(body).toHaveValue(secondSuggestion.body);
  await form.getByRole("button", { name: "Draft from author suggestion" }).click();
  await expect.element(key).toHaveValue("retry-fulfillment");
  await expect.element(body).toHaveValue(suggestion.body);
  await form.getByRole("button", { name: "Propose revision" }).click();
  expect(send).toHaveBeenCalledExactlyOnceWith({
    action: "propose-knowledge",
    scope: "project",
    key: "retry-fulfillment",
    baseVersion: 0,
    requiredCommit: null,
    content: {
      kind: "knowledge",
      ...suggestion,
      source: `request:${requestId}/route@2 · repository:orders · candidate:${sha} · knowledge-suggestion@1`,
    },
  });
});

it("locates a pinned historical version by exact reference and proposes a classified revision against the current release", async () => {
  const old = {
    id: "first",
    scope: "global",
    key: "retry",
    baseVersion: 0,
    content: {
      kind: "knowledge",
      body: "Check for an existing result first.",
      source: "incident-3",
    },
    contentHash: hash,
    requiredCommit: null,
    decision: "approve",
    note: null,
    version: 1,
    status: "active",
  } as const;
  const send = vi.fn();
  await using screen = await render(
    <GovernanceAssets
      state={{
        ...emptyState,
        generation: 1,
        proposals: [
          {
            ...old,
            id: "current",
            baseVersion: 9,
            version: 10,
            content: {
              ...old.content,
              capture: {
                category: "verification-recovery",
                decisionUse: "Decide whether to retry.",
                applicability: "The result might already exist.",
              },
            },
          },
          { ...old, id: "project-retry", scope: "project" },
          old,
        ],
        snapshot: [
          {
            generation: 1,
            scope: "global",
            key: old.key,
            version: 1,
            proposalId: old.id,
            status: "active",
          },
        ],
      }}
      send={send}
      requestId={requestId}
      routeVersion={routeVersion}
      receipts={[]}
      outcomes={[]}
      onCandidateChange={() => {}}
    />,
  );
  await screen.getByText("Knowledge, regression cases and verification policies").click();
  const categoryFilter = screen.getByRole("combobox", { name: "Filter by knowledge category" });
  await categoryFilter.selectOptions("verification-recovery");
  await expect.element(screen.getByText("global/retry@10", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("global/retry@1", { exact: true })).not.toBeInTheDocument();
  await categoryFilter.selectOptions("");
  await screen
    .getByRole("searchbox", { name: "Search asset keys or references" })
    .fill("global/retry@1");
  await expect
    .element(screen.getByText("global/retry@10", { exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByText("project/retry@1", { exact: true }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("global/retry@1", { exact: true }).nth(1)).toBeVisible();
  await screen.getByRole("textbox", { name: "Stable asset key" }).fill("other-draft");
  await screen.getByText("global/retry@1", { exact: true }).first().click();
  await expect
    .element(screen.getByText(/global\/retry@1.*Needs classification.*Approved/))
    .toBeVisible();
  await screen.getByRole("button", { name: "Revise knowledge" }).click();

  const form = screen.getByRole("form", { name: "Propose an asset revision" });
  await expect
    .element(form.getByRole("textbox", { name: "Stable asset key" }))
    .toHaveValue("retry");
  await expect.element(form.getByRole("spinbutton", { name: "Parent release" })).toHaveValue(10);
  await expect
    .element(form.getByRole("textbox", { name: "Reusable guidance" }))
    .toHaveValue(old.content.body);
  await form
    .getByRole("combobox", { name: "Knowledge category" })
    .selectOptions("troubleshooting-sop");
  await form
    .getByRole("textbox", { name: "Decision this informs" })
    .fill("Decide whether to reissue a command.");
  await form.getByRole("textbox", { name: "Applies when" }).fill("The request timed out.");
  await form.getByRole("button", { name: "Propose revision" }).click();
  expect(send).toHaveBeenCalledExactlyOnceWith({
    action: "propose-knowledge",
    scope: "global",
    key: old.key,
    baseVersion: 10,
    requiredCommit: null,
    content: {
      ...old.content,
      capture: {
        category: "troubleshooting-sop",
        decisionUse: "Decide whether to reissue a command.",
        applicability: "The request timed out.",
      },
    },
  });
  await form.getByRole("button", { name: "Cancel revision" }).click();
  await expect
    .element(form.getByRole("textbox", { name: "Stable asset key" }))
    .toHaveValue("other-draft");
});

it("opens the original pending proposal and uses its existing decision command", async () => {
  const send = vi.fn();
  const proposal = {
    id: "old-proposal",
    scope: "project",
    key: "legacy-rule",
    baseVersion: 0,
    content: { kind: "knowledge", body: "Original proposal body", source: "original document" },
    contentHash: hash,
    requiredCommit: null,
    decision: null,
    note: null,
    version: null,
    status: "active",
  } as const;
  await using screen = await render(
    <details>
      <summary>Request governance</summary>
      <GovernanceAssets
        focusedProposal={{ proposalId: proposal.id }}
        state={{ ...emptyState, proposals: [proposal] }}
        send={send}
        requestId={requestId}
        routeVersion={routeVersion}
        receipts={[]}
        outcomes={[]}
        onCandidateChange={() => {}}
      />
    </details>,
  );
  await expect.element(screen.getByText("Original proposal body")).toBeVisible();
  expect(document.activeElement?.textContent).toContain("legacy-rule");
  await screen.getByRole("textbox", { name: "Decision note" }).fill("Owner approved");
  await screen.getByRole("button", { name: "Publish revision" }).click();
  expect(send).toHaveBeenCalledExactlyOnceWith({
    action: "decide-asset",
    proposalId: proposal.id,
    contentHash: hash,
    decision: "approve",
    note: "Owner approved",
  });
});
