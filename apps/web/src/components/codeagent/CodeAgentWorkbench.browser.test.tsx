import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { codeAgentStatus } from "../../state/codeAgent";
import { HostStatus } from "./CodeAgentWorkbench";

vi.mock(import("../../state/codeAgent"), () => ({ codeAgentStatus: vi.fn() }));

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
