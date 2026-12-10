import {
  AuthFilesystemReadScope,
  EnvironmentId,
  type CodeAgentKnowledgePublished,
  type CodeAgentReview,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  codeAgentDecide,
  codeAgentKnowledgeProjects,
  codeAgentKnowledgePublished,
  codeAgentReview,
  codeAgentStatus,
} from "../../state/codeAgent";
import { useEnvironmentScope } from "../../state/session";
import { HostStatus } from "./CodeAgentWorkbench";

vi.mock(import("../../state/codeAgent"), () => ({
  codeAgentStatus: vi.fn(),
  codeAgentReview: vi.fn(),
  codeAgentKnowledgeProjects: vi.fn(),
  codeAgentKnowledgePublished: vi.fn(),
  codeAgentDecide: { permissionAtom: vi.fn() } as never,
  codeAgentClaim: undefined as never,
  codeAgentInvite: undefined as never,
  codeAgentUnpair: undefined as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({ useAtomCommand: vi.fn() }));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: vi.fn(),
}));

it("hides stale readings while disconnected and checks the next host response", async () => {
  const environmentId = EnvironmentId.make("qa-workstation");
  const connected = { phase: "connected", error: null, traceId: null } as const;
  const host = { environmentId, label: "Workstation", connection: connected };
  const status = Atom.make(AsyncResult.success({ environmentId, protocolVersion: 1 }));
  vi.mocked(codeAgentStatus).mockReturnValue(status);

  const view = (props: Parameters<typeof HostStatus>[0]) => (
    <AppAtomRegistryProvider>
      <HostStatus {...props} />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(view({ host, supported: true }));
  await expect.element(screen.getByText("qa-workstation")).toBeVisible();
  await expect.element(screen.getByText("1", { exact: true })).toBeVisible();
  await screen.rerender(
    view({ host: { ...host, connection: { ...connected, phase: "offline" } }, supported: true }),
  );
  await expect.element(screen.getByRole("status")).toHaveTextContent("Offline");
  await expect.element(screen.getByText("qa-workstation")).not.toBeInTheDocument();

  appAtomRegistry.set(status, AsyncResult.success({ environmentId, protocolVersion: 7 }));
  await screen.rerender(view({ host, supported: true }));
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Incompatible codeAgent protocol.");
  await expect.element(screen.getByText("7", { exact: true })).toBeVisible();
  await screen.rerender(view({ host, supported: false }));
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("This host does not support codeAgent.");
  await expect.element(screen.getByText("qa-workstation")).not.toBeInTheDocument();
});

it("browses published knowledge in an authenticated session before owner pairing", async () => {
  const environmentId = EnvironmentId.make("knowledge-workstation");
  const host = {
    environmentId,
    label: "Workstation",
    connection: { phase: "connected", error: null, traceId: null } as const,
  };
  vi.mocked(useEnvironmentScope).mockImplementation(
    (env, scope) => env === environmentId && scope === AuthFilesystemReadScope,
  );
  vi.mocked(codeAgentStatus).mockReturnValue(
    Atom.make(AsyncResult.success({ environmentId, protocolVersion: 1 })),
  );
  vi.mocked(codeAgentReview).mockReturnValue(
    Atom.make(AsyncResult.success<CodeAgentReview>({ paired: false })),
  );
  vi.mocked(codeAgentDecide.permissionAtom).mockReturnValue(Atom.make(true));
  vi.mocked(codeAgentKnowledgeProjects).mockReturnValue(
    Atom.make(
      AsyncResult.success([
        { id: "pilot", name: "Pilot" },
        { id: "docs", name: "Documentation" },
      ]),
    ),
  );
  vi.mocked(codeAgentKnowledgePublished).mockImplementation(({ input: { projectId } }) =>
    Atom.make(
      AsyncResult.success<CodeAgentKnowledgePublished>({
        rootPath: "/vault/" + projectId,
        status: "ready",
        available:
          projectId === "pilot"
            ? [
                {
                  key: "validation",
                  scope: "project",
                  version: 1,
                  content: {
                    kind: "knowledge",
                    body: "# Validation guide\n\nRun the targeted checks.",
                    source: "Engineering",
                  },
                  requiredCommit: null,
                  path: "validation.md",
                },
              ]
            : [],
      }),
    ),
  );

  await using screen = await render(
    <AppAtomRegistryProvider>
      <HostStatus host={host} supported reviewSupported knowledgeBrowseSupported />
    </AppAtomRegistryProvider>,
  );
  const library = screen.getByRole("region", { name: "Knowledge library" });
  await expect.element(library.getByText("/vault/pilot", { exact: true })).toBeVisible();
  await library.getByText("Validation guide", { exact: true }).click();
  await expect.element(library.getByText(/Run the targeted checks/)).toBeVisible();
  await expect
    .element(library.getByRole("button", { name: "Sync knowledge library" }))
    .not.toBeInTheDocument();
  await library.getByRole("combobox", { name: "Project" }).click();
  await page.getByRole("option", { name: "Documentation" }).click();
  await expect.element(library.getByText("/vault/docs", { exact: true })).toBeVisible();
  await expect
    .element(library.getByText("Validation guide", { exact: true }))
    .not.toBeInTheDocument();
});
