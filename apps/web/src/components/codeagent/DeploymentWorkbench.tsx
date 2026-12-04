import type { CodeAgentDeploymentService, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { randomUUID } from "~/lib/utils";
import { codeAgentDeploymentRead, codeAgentDeploymentWrite } from "../../state/codeAgent";
import { useEnvironmentQuery, formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Input } from "../ui/input";
import { Button } from "../ui/button";

type ServiceRow = CodeAgentDeploymentService & { rowId: string };
type Choice = { requestId: string; version: number; name: string };
export function DeploymentWorkbench({
  env,
  requestId,
  routeVersion,
  disabled,
  choices,
}: {
  env: EnvironmentId;
  requestId: string;
  routeVersion: number;
  disabled: boolean;
  choices: readonly Choice[];
}) {
  const m = useMessages(),
    gt = useGT(),
    context = { requestId, routeVersion };
  const q = useEnvironmentQuery(codeAgentDeploymentRead({ environmentId: env, input: context }), m);
  const write = useAtomCommand(codeAgentDeploymentWrite, { reportFailure: false });
  const [draft, setDraft] = useState<{ revision: number; rows: readonly ServiceRow[] } | null>(
    null,
  );
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const blank = {
    name: "",
    candidateRequestId: requestId,
    candidateRouteVersion: routeVersion,
    versionUrl: null,
  };
  const services =
    draft?.rows ??
    (q.data?.services.length
      ? q.data.services.map((s) => ({ ...s, rowId: s.name }))
      : [{ ...blank, rowId: "new" }]);
  const setRows = (rows: readonly ServiceRow[]) =>
    setDraft({ revision: draft?.revision ?? q.data?.revision ?? 0, rows });
  const change = (i: number, data: Partial<CodeAgentDeploymentService>) =>
    setRows(services.map((s, n) => (n === i ? { ...s, ...data } : s)));
  return (
    <details>
      <summary>{gt`Deployment versions`}</summary>
      {(q.error || error) && <p role="alert">{error || q.error}</p>}
      <form
        method="post"
        onSubmit={(e) => {
          e.preventDefault();
          if (!q.data || busy) return;
          setBusy(true);
          setError("");
          void write({
            environmentId: env,
            input: {
              ...context,
              expectedRevision: draft?.revision ?? q.data.revision,
              services: services.map(({ rowId: _rowId, ...service }) => service),
            },
          })
            .then((r) => {
              if (r._tag === "Failure") setError(formatEnvironmentQueryError(r.cause, m));
              else {
                setDraft(null);
                q.refresh();
              }
            })
            .finally(() => setBusy(false));
        }}
      >
        <fieldset className="space-y-3" disabled={disabled || busy || !q.data}>
          {services.map((s, i) => (
            <fieldset key={s.rowId} className="grid gap-2 rounded border p-3">
              <legend>{gt`Service ${i + 1}`}</legend>
              <label className="grid gap-1">
                <T>Service name</T>
                <Input
                  required
                  value={s.name}
                  onChange={(e) => change(i, { name: e.target.value })}
                />
              </label>
              <label className="grid gap-1">
                <T>Service candidate</T>
                <select
                  value={s.candidateRequestId}
                  onChange={(e) => {
                    const item = choices.find((c) => c.requestId === e.target.value);
                    if (item)
                      change(i, {
                        candidateRequestId: item.requestId,
                        candidateRouteVersion: item.version,
                      });
                  }}
                >
                  {choices.map((c) => (
                    <option key={c.requestId} value={c.requestId}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="grid gap-1">
                <T>Version endpoint</T>
                <Input
                  type="url"
                  value={s.versionUrl ?? ""}
                  onChange={(e) => change(i, { versionUrl: e.target.value || null })}
                />
              </label>
              {services.length > 1 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setRows(services.filter((_, n) => n !== i))}
                >
                  <T>Remove service</T>
                </Button>
              )}
            </fieldset>
          ))}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={services.length >= 24}
            onClick={() => setRows([...services, { ...blank, rowId: randomUUID() }])}
          >
            <T>Add service</T>
          </Button>{" "}
          <Button type="submit" size="sm">
            <T>Save deployment plan</T>
          </Button>
        </fieldset>
      </form>
      {q.data?.round && (
        <ul>
          {(q.data.round.end ?? q.data.round.start).map((s) => (
            <li key={s.name}>
              {s.name} · {s.problem ?? s.observed?.sha}
            </li>
          ))}
        </ul>
      )}
      <Button type="button" variant="ghost" size="sm" onClick={q.refresh}>
        <T>Refresh</T>
      </Button>
    </details>
  );
}
