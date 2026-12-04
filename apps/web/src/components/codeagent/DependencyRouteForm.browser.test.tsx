import { EnvironmentId, type CodeAgentDependencyPreview } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { codeAgentDependencyPreview } from "../../state/codeAgent";
import { DependencyRouteForm } from "./DependencyRouteForm";

vi.mock(import("../../state/codeAgent"), () => ({ codeAgentDependencyPreview: vi.fn() }));

it("requires a fresh dependency diff after editing the target and sends the reviewed fingerprint", async () => {
  const env = EnvironmentId.make("pilot");
  const repo = {
    id: "repository",
    version: 1,
    name: "Application",
    folder: "/pilot",
    baseBranch: "main",
    baseSha: "b".repeat(40),
    blocker: null,
  };
  const request = {
    id: "next",
    requirement: "Reuse the first change",
    recommendation: {
      route: "simple" as const,
      repositoryId: repo.id,
      reason: "",
      acceptance: [],
      question: null,
    },
    decisions: [],
    attempts: [],
    outcomes: [],
  };
  const earlier = {
    ...request,
    id: "first",
    requirement: "First confirmation change",
    decisions: [
      { version: 1, route: "simple" as const, repositoryId: repo.id, note: "", decidedAt: 1 },
    ],
    outcomes: [
      {
        routeVersion: 1,
        result: {
          outcome: "candidate" as const,
          candidate: {
            repositoryId: repo.id,
            repositoryVersion: 1,
            worktree: "/pilot/first",
            baseBranch: "main",
            baseSha: repo.baseSha,
            branch: "feature",
            sha: "a".repeat(40),
            summary: "First confirmation change",
            checks: [],
          },
        },
      },
    ],
  };
  const start = { kind: "candidate" as const, requestId: earlier.id };
  const preview: CodeAgentDependencyPreview = {
    requestId: request.id,
    expectedVersion: 0,
    repositoryId: repo.id,
    start,
    startSha: "a".repeat(40),
    startBranch: "feature",
    repositoryVersion: 1,
    targetBranch: "main",
    targetSha: repo.baseSha,
    mergeBase: repo.baseSha,
    repository: "github.com/example/test",
    diffHash: "1".repeat(64),
    fingerprint: "2".repeat(64),
    files: [{ path: "first.html", status: "A" }],
    patch: "+confirmed",
  };
  const result = Atom.make(AsyncResult.success(preview));
  vi.mocked(codeAgentDependencyPreview).mockReturnValue(result);
  const confirm = vi.fn();
  await using view = await render(
    <AppAtomRegistryProvider>
      <DependencyRouteForm
        env={env}
        request={request}
        requests={[request, earlier]}
        repositories={[repo]}
        dependencySupported
        disabled={false}
        onConfirm={confirm}
        onCancel={() => {}}
      />
    </AppAtomRegistryProvider>,
  );
  await view
    .getByRole("combobox", { name: "Development starting point" })
    .selectOptions("candidate");
  await view
    .getByRole("combobox", { name: "Candidate from another request" })
    .selectOptions(earlier.id);
  const agree = view.getByRole("button", { name: "Confirm route and dependency changes" });
  await expect.element(agree).toBeDisabled();
  await view.getByRole("button", { name: "Preview dependency changes" }).click();
  await expect.element(view.getByText("A first.html")).toBeVisible();
  await expect.element(view.getByText(preview.startSha)).toBeVisible();
  await view.getByRole("button", { name: "Confirm route and dependency changes" }).click();
  expect(confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "select-route",
      dependency: { start, targetBranch: "main", fingerprint: preview.fingerprint },
    }),
  );
  await view.getByRole("textbox", { name: "Pull request target" }).fill("integration");
  await expect.element(agree).toBeDisabled();
  await expect.element(view.getByText("A first.html")).not.toBeInTheDocument();
  await view.getByRole("combobox", { name: "Development starting point" }).selectOptions("branch");
  await expect.element(view.getByRole("textbox", { name: "Starting branch" })).toBeVisible();
  await expect.element(agree).toBeDisabled();
});
