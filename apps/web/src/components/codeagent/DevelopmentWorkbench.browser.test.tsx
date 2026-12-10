import {
  EnvironmentId,
  type CodeAgentDevelopmentCommand,
  type CodeAgentDevelopmentState,
  type CodeAgentKnowledgeCommand,
  type CodeAgentKnowledgeState,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  codeAgentDevelopment,
  codeAgentDevelopmentWrite,
  codeAgentKnowledgeRead,
  codeAgentKnowledgeWrite,
} from "../../state/codeAgent";
import { DevelopmentWorkbench } from "./DevelopmentWorkbench";

const { sendDevelopment, sendKnowledge } = vi.hoisted(() => ({
  sendDevelopment: vi.fn(),
  sendKnowledge: vi.fn(),
}));

vi.mock(import("../../state/codeAgent"), () => ({
  codeAgentDevelopment: vi.fn(),
  codeAgentDevelopmentWrite: undefined as never,
  codeAgentKnowledgeRead: vi.fn(),
  codeAgentKnowledgeWrite: { permissionAtom: vi.fn() } as never,
}));

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: unknown) =>
    command === codeAgentDevelopmentWrite ? sendDevelopment : sendKnowledge) as never,
}));

const environmentId = EnvironmentId.make("host");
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

function workbench(writable = true) {
  return (
    <AppAtomRegistryProvider>
      <DevelopmentWorkbench env={environmentId} writable={writable} knowledgeSupported />
    </AppAtomRegistryProvider>
  );
}

it("opens the knowledge library for a project with no requirement or repository and can return to the default location", async () => {
  const development = Atom.make(
    AsyncResult.success<CodeAgentDevelopmentState>({ profiles: [], projects: [] }),
  );
  const vault = Atom.make(AsyncResult.success<CodeAgentKnowledgeState>(emptyVault));
  vi.mocked(codeAgentDevelopment).mockReturnValue(Atom.make((get) => get(development)));
  vi.mocked(codeAgentKnowledgeRead).mockReturnValue(Atom.make((get) => get(vault)));
  vi.mocked(codeAgentKnowledgeWrite.permissionAtom).mockReturnValue(Atom.make(true));
  sendDevelopment.mockImplementation(async ({ input }: { input: CodeAgentDevelopmentCommand }) => {
    if (input.action !== "create-project") throw new Error("Expected project creation");
    appAtomRegistry.set(
      development,
      AsyncResult.success({
        profiles: [],
        projects: [{ id: "project", name: input.name, repositories: [], requests: [] }],
      }),
    );
    appAtomRegistry.set(
      vault,
      AsyncResult.success({
        ...emptyVault,
        configuredPath: input.knowledgePath ?? null,
        rootPath: input.knowledgePath ?? null,
        status: "ready",
      }),
    );
    return { _tag: "Success", value: { id: "project" } };
  });
  sendKnowledge.mockImplementation(async ({ input }: { input: CodeAgentKnowledgeCommand }) => {
    if (input.action !== "configure") throw new Error("Expected directory change");
    appAtomRegistry.set(vault, AsyncResult.success(emptyVault));
    return { _tag: "Success", value: emptyVault };
  });

  await using screen = await render(workbench());
  const create = screen.getByRole("form", { name: "New project" });
  const path = create.getByRole("textbox", { name: "Knowledge library path (optional)" });
  await create.getByRole("textbox", { name: "Project name" }).fill("Pilot");
  await path.fill("/vault/draft");
  await create.getByRole("button", { name: "Use project directory" }).click();
  await expect.element(path).toHaveValue("");
  await path.fill("/vault/Pilot");
  await create.getByRole("button", { name: "Create project" }).click();

  const library = screen.getByRole("region", { name: "Knowledge library" });
  await expect.element(library.getByText("/vault/Pilot", { exact: true })).toBeVisible();
  await library.getByRole("button", { name: "Use project directory" }).click();
  await expect
    .element(library.getByRole("status"))
    .toHaveTextContent("Waiting for a project directory");
  expect(sendKnowledge).toHaveBeenLastCalledWith({
    environmentId,
    input: { action: "configure", projectId: "project", path: null, commandId: expect.any(String) },
  });
});

it("updates knowledge in the open project and lets the owner bind and review a conflicting file", async () => {
  const development = Atom.make(
    AsyncResult.success<CodeAgentDevelopmentState>({
      profiles: [],
      projects: [{ id: "project", name: "Pilot", repositories: [], requests: [] }],
    }),
  );
  const accepted = {
    kind: "knowledge" as const,
    body: "Use the current API.",
    source: "Approved check",
  };
  const edited = { ...accepted, body: "Use the new API.", source: "Maintainer's note" };
  const path = "/vault/Pilot/api.md";
  const contentHash = "a".repeat(64);
  const synced: CodeAgentKnowledgeState = {
    ...emptyVault,
    configuredPath: "/vault",
    rootPath: "/vault",
    status: "ready",
    lastSyncedAt: 1_798_000_000_000,
    bindingCandidates: [{ projectId: "match", name: "Pilot from vault", path: "/vault/Pilot" }],
  };
  const bound: CodeAgentKnowledgeState = {
    ...synced,
    bindingCandidates: [],
    revisions: [
      {
        id: "conflict",
        scope: "project",
        key: "api",
        path,
        kind: "conflict",
        baseVersion: 1,
        contentHash,
        content: edited,
        requiredCommit: null,
        approved: { version: 2, content: accepted, requiredCommit: null },
      },
    ],
  };
  const approved: CodeAgentKnowledgeState = {
    ...bound,
    revisions: [],
    available: [
      {
        scope: "project",
        key: "api",
        title: "API review",
        version: 3,
        path,
        content: edited,
        requiredCommit: null,
      },
    ],
  };
  const vault = Atom.make(AsyncResult.success<CodeAgentKnowledgeState>(emptyVault));
  vi.mocked(codeAgentDevelopment).mockReturnValue(Atom.make((get) => get(development)));
  vi.mocked(codeAgentKnowledgeRead).mockReturnValue(Atom.make((get) => get(vault)));
  vi.mocked(codeAgentKnowledgeWrite.permissionAtom).mockReturnValue(Atom.make(true));
  sendKnowledge.mockImplementation(async ({ input }: { input: CodeAgentKnowledgeCommand }) => {
    const next = input.action === "bind-project" ? bound : approved;
    appAtomRegistry.set(vault, AsyncResult.success(next));
    return { _tag: "Success", value: next };
  });

  await using screen = await render(workbench());
  const library = screen.getByRole("region", { name: "Knowledge library" });
  await expect
    .element(library.getByRole("status"))
    .toHaveTextContent("Waiting for a project directory");
  appAtomRegistry.set(vault, AsyncResult.success(synced));
  await expect.element(library.getByText("Pilot from vault", { exact: true })).toBeVisible();
  await library.getByRole("button", { name: "Bind knowledge project" }).click();
  await library.getByText("Conflicting edit · Project knowledge · api", { exact: true }).click();
  await expect.element(library.getByText(accepted.body, { exact: true })).toBeVisible();
  await expect.element(library.getByText(edited.body, { exact: true })).toBeVisible();
  await expect.element(library.getByText(path, { exact: true })).toBeVisible();

  await screen.rerender(workbench(false));
  await expect
    .element(library.getByRole("button", { name: "Approve knowledge revision" }))
    .not.toBeInTheDocument();
  await screen.rerender(workbench());
  await library.getByRole("button", { name: "Approve knowledge revision" }).click();
  expect(sendKnowledge).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      action: "decide-revision",
      projectId: "project",
      commandId: expect.any(String),
      revisionId: "conflict",
      contentHash,
      decision: "approve",
    },
  });
  await expect
    .element(library.getByText("Project knowledge · Version 3", { exact: true }))
    .toBeVisible();
  await library.getByText("API review", { exact: true }).click();
  await expect.element(library.getByText("api", { exact: true })).toBeVisible();
  await expect.element(library.getByText(edited.source, { exact: true })).toBeVisible();
});
