import { useAtomValue } from "@effect/atom-react";
import type { CodeAgentRevision, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";
import { codeAgentEvidence, codeAgentStages, codeAgentStartStage } from "../../state/codeAgent";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

function EvidenceImage({
  env,
  attemptId,
  receipt,
  sha256,
}: {
  env: EnvironmentId;
  attemptId: string;
  receipt: string;
  sha256: string;
}) {
  const gt = useGT(),
    m = useMessages();
  const [unreadable, setUnreadable] = useState(false);
  const query = useEnvironmentQuery(
    codeAgentEvidence({ environmentId: env, input: { attemptId, receipt } }),
    m,
  );
  const data = query.isSuccess && !query.isPending ? query.data : null;
  if (query.error || (data && data.sha256 !== sha256))
    return <p role="alert">{query.error ?? gt`The evidence digest has changed.`}</p>;
  if (!data)
    return (
      <p role="status">
        <T>Loading…</T>
      </p>
    );
  if (unreadable)
    return (
      <p role="alert">
        <T>The screenshot could not be displayed.</T>
      </p>
    );
  return (
    <img
      className="max-h-[36rem] max-w-full rounded-md border object-contain"
      src={"data:image/png;base64," + data.data}
      onError={() => setUnreadable(true)}
      alt={gt`Reviewer screenshot`}
    />
  );
}

export function RoleTasks({ env, revision }: { env: EnvironmentId; revision: CodeAgentRevision }) {
  const m = useMessages(),
    gt = useGT();
  const query = useEnvironmentQuery(codeAgentStages({ environmentId: env, input: {} }), m);
  const start = useAtomCommand(codeAgentStartStage);
  const writable = useAtomValue(codeAgentStartStage.permissionAtom(env));
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const starting = useRef(false);
  const data = query.isSuccess ? query.data : null;
  const [openEvidence, setOpenEvidence] = useState<string | null>(null);
  return (
    <section className="space-y-3 border-t pt-4" aria-label={gt`Role tasks`}>
      <div className="flex items-center justify-between">
        <h3 className="font-medium">
          <T>Role tasks</T>
        </h3>
        <Button variant="ghost" size="sm" onClick={query.refresh}>
          <T>Refresh</T>
        </Button>
      </div>
      {data && !data.profiles.length && (
        <p className="text-sm text-muted-foreground">
          <T>No isolated role profile is configured on this host.</T>
        </p>
      )}
      {data && data.profiles.length > 0 && revision.receipt?.decision !== "approve" && (
        <p className="text-sm">
          <T>Approve the current revision to start a role task.</T>
        </p>
      )}
      {data && writable && revision.receipt?.decision === "approve" && (
        <div className="flex flex-wrap gap-2">
          {data.profiles.map((p) => {
            const latest = data.attempts.find(
              (a) => a.revision === revision.revision && a.role === p.role,
            );
            const ended = latest && ["cancelled", "stopped", "skipped"].includes(latest.status);
            const begin = () => {
              if (starting.current) return;
              starting.current = true;
              setPending(true);
              setError(null);
              return Promise.resolve()
                .then(() =>
                  start({
                    environmentId: env,
                    input: {
                      role: p.role,
                      profileId: p.id,
                      generation: latest ? latest.generation + (ended ? 1 : 0) : 1,
                      revision: revision.revision,
                      bodyHash: revision.bodyHash,
                    },
                  }),
                )
                .then((result) => {
                  if (result._tag === "Failure")
                    setError(formatEnvironmentQueryError(result.cause, m));
                  query.refresh();
                })
                .finally(() => {
                  starting.current = false;
                  setPending(false);
                });
            };
            return (
              <Button
                key={p.id}
                size="sm"
                variant="outline"
                disabled={pending || (!!latest && !ended && latest.status !== "queued")}
                onClick={() => void begin()}
              >
                {p.role === "author" ? <T>Start author</T> : <T>Start reviewer</T>} · {p.id} ·{" "}
                {p.model}
              </Button>
            );
          })}
        </div>
      )}
      {data?.attempts.map((a) => (
        <div key={a.attemptId} className="space-y-1 border-l pl-3 text-sm">
          <div>
            {a.role === "author" ? <T>Author</T> : <T>Reviewer</T>} · {a.model} · <T>Revision</T>{" "}
            {a.revision} · {a.status}
          </div>
          <div className="break-all font-mono text-xs">{a.hostRunId ?? a.attemptId}</div>
          {a.detail && <p>{a.detail}</p>}
          {a.threadId && <div className="break-all font-mono text-xs">{a.threadId}</div>}
        </div>
      ))}
      {data?.evidence.map((ev) => (
        <div key={ev.receipt} className="space-y-2 border-l pl-3 text-sm">
          <Button
            size="sm"
            variant="outline"
            aria-expanded={openEvidence === ev.receipt}
            onClick={() => setOpenEvidence(openEvidence === ev.receipt ? null : ev.receipt)}
          >
            <T>Reviewer screenshot</T> · {new Date(ev.capturedAt).toLocaleString()}
          </Button>
          {openEvidence === ev.receipt && (
            <>
              <p className="break-all text-xs">
                {ev.url} · {ev.width} × {ev.height}
              </p>
              <EvidenceImage
                env={env}
                attemptId={ev.attemptId}
                receipt={ev.receipt}
                sha256={ev.sha256}
              />
            </>
          )}
        </div>
      ))}
      {(error || query.error) && (
        <p role="alert" className="text-sm">
          {error ?? query.error}
        </p>
      )}
    </section>
  );
}
