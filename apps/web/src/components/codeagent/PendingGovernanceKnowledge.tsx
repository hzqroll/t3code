import { useState } from "react";
import type { CodeAgentPendingKnowledgeProposal, EnvironmentId } from "@t3tools/contracts";
import { T, useMessages } from "gt-react";
import { codeAgentCaptureProposals } from "../../state/codeAgent";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";

export function PendingGovernanceKnowledge({
  env,
  projectId,
  onOpen,
}: {
  env: EnvironmentId;
  projectId: string;
  onOpen: (proposal: CodeAgentPendingKnowledgeProposal) => void;
}) {
  const m = useMessages();
  const [history, setHistory] = useState<string[]>([]);
  const after = history.at(-1);
  const query = useEnvironmentQuery(
    codeAgentCaptureProposals({
      environmentId: env,
      input: { projectId, ...(after ? { after } : {}) },
    }),
    m,
  );
  const next = query.data?.nextCursor;
  if (query.error) return <p role="alert">{query.error}</p>;
  if (!query.data || (!query.data.items.length && !after)) return null;
  return (
    <div className="space-y-2">
      <h5 className="font-medium">
        <T>Pending governance proposals</T>
      </h5>
      <ul className="space-y-2">
        {query.data.items.map((proposal) => (
          <li
            key={proposal.proposalId}
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-s-2 ps-3"
          >
            <div className="min-w-0 flex-1 basis-44">
              <p className="break-words font-medium">{proposal.title || proposal.key}</p>
              <p className="break-words text-xs text-muted-foreground">
                {proposal.requirement} · <code>{proposal.key}</code>
              </p>
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => onOpen(proposal)}>
              <T>Review original proposal</T>
            </Button>
          </li>
        ))}
      </ul>
      {(after || next) && (
        <div className="flex gap-2">
          {after && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setHistory(history.slice(0, -1))}
            >
              <T>Previous page</T>
            </Button>
          )}
          {next && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setHistory([...history, next])}
            >
              <T>Next page</T>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
