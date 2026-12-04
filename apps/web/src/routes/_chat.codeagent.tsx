import { createFileRoute } from "@tanstack/react-router";

import { CodeAgentWorkbench } from "../components/codeagent/CodeAgentWorkbench";

export const Route = createFileRoute("/_chat/codeagent")({
  validateSearch: (raw: Record<string, unknown>) => ({
    env: typeof raw.env === "string" && raw.env.trim() ? raw.env.trim() : undefined,
  }),
  component: CodeAgentWorkbench,
});
