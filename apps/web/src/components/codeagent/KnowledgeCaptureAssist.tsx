import type {
  CodeAgentCaptureAssistResult,
  CodeAgentCaptureDraft,
  EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import {
  codeAgentCaptureAssistRead,
  codeAgentCaptureAssistRun,
  codeAgentKnowledgePublished,
} from "../../state/codeAgent";
import { useEnvironment } from "../../state/environments";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { captureCardLabels } from "./KnowledgeCaptureCardLabel";

type References = CodeAgentCaptureAssistResult["references"];
function sameReferences(a: References, b: References) {
  return (
    a.length === b.length &&
    a.every((ref) => b.some((other) => ref.key === other.key && ref.version === other.version))
  );
}

type Props = { environmentId: EnvironmentId; draft: CodeAgentCaptureDraft; dirty: boolean };
export function KnowledgeCaptureAssist(props: Props) {
  const host = useEnvironment(props.environmentId);
  const [open, setOpen] = useState(false);
  if (host?.serverConfig?.environment.capabilities.codeAgentCaptureAssist !== true) return null;
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer">
        <T>Ask for a knowledge review</T>
      </summary>
      {open && (
        <AssistPanel
          key={`${props.environmentId}/${props.draft.projectId}/${props.draft.id}`}
          {...props}
        />
      )}
    </details>
  );
}
function AssistPanel({ environmentId, draft, dirty }: Props) {
  const m = useMessages(),
    gt = useGT();
  const read = useEnvironmentQuery(
    codeAgentCaptureAssistRead({
      environmentId,
      input: { projectId: draft.projectId, draftId: draft.id },
    }),
    m,
  );
  const cards = useEnvironmentQuery(
    codeAgentKnowledgePublished({ environmentId, input: { projectId: draft.projectId } }),
    m,
  );
  const run = useAtomCommand(codeAgentCaptureAssistRun, { reportFailure: false });
  const allowed = useAtomValue(codeAgentCaptureAssistRun.permissionAtom(environmentId));
  const [selected, setSelected] = useState<{ key: string; version: number }[]>([]);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const available = (cards.data?.available ?? []).filter(
    (card) => card.scope === "project" && card.key !== draft.base?.key,
  );
  const cardLabels = captureCardLabels(available);
  const references = selected;
  const changedSelection = references.some(
    (r) => !available.some((c) => c.key === r.key && c.version === r.version),
  );
  const history = read.isSuccess && !read.isPending ? (read.data ?? []) : [];
  const latest = history.find((r) => r.id === historyId) ?? history[0];
  const selectedFailed = history.some(
    (r) =>
      r.status === "failed" &&
      !r.stale &&
      r.reviewedHash === draft.reviewedHash &&
      sameReferences(r.references, references),
  );
  const stale =
    latest &&
    (latest.stale ||
      draft.targetStale ||
      !["review", "incomplete"].includes(draft.status) ||
      latest.reviewedHash !== draft.reviewedHash ||
      dirty);
  const referenceLabel = (ref: References[number]) =>
    available.some((card) => card.key === ref.key && card.version === ref.version)
      ? cardLabels.get(ref.key)!
      : `${draft.base?.key === ref.key && draft.base.version === ref.version ? draft.base.title : ref.key} · v${ref.version}`;
  async function request() {
    if (busy || dirty || !allowed || changedSelection) return;
    setBusy(true);
    setError("");
    const response = await run({
      environmentId,
      input: {
        projectId: draft.projectId,
        draftId: draft.id,
        reviewedHash: draft.reviewedHash,
        references,
        retry: selectedFailed,
      },
    });
    if (response._tag === "Failure") setError(formatEnvironmentQueryError(response.cause, m));
    else setHistoryId(response.value.id);
    read.refresh();
    setBusy(false);
  }
  const labels = {
    new: gt`Create a new card`,
    revise: gt`Revise an approved card`,
    covered: gt`Covered by approved knowledge`,
    insufficient: gt`More evidence needed`,
  };
  return (
    <section className="mt-2 grid gap-2">
      {draft.base && (
        <p className="break-words text-sm">{gt`Included baseline: ${draft.base.title} v${draft.base.version}`}</p>
      )}
      {!!available.length && (
        <fieldset className="grid max-h-40 gap-1 overflow-auto">
          <legend>
            <T>Compare with approved project knowledge</T>
          </legend>
          {available.map((c) => (
            <label key={c.key} className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={selected.some((r) => r.key === c.key && r.version === c.version)}
                disabled={
                  busy ||
                  (!selected.some((r) => r.key === c.key) &&
                    references.length >= (draft.base ? 2 : 3))
                }
                onChange={(e) =>
                  setSelected(
                    e.target.checked
                      ? [
                          ...selected.filter((r) => r.key !== c.key),
                          { key: c.key, version: c.version },
                        ]
                      : selected.filter((r) => r.key !== c.key),
                  )
                }
              />
              <span className="break-words">{cardLabels.get(c.key)}</span>
            </label>
          ))}
        </fieldset>
      )}
      {changedSelection && (
        <div role="status">
          <T>A selected version changed.</T>{" "}
          <Button size="sm" type="button" variant="ghost" onClick={() => setSelected([])}>
            <T>Clear selection</T>
          </Button>
        </div>
      )}
      {dirty && (
        <p role="status">
          <T>Save your edits before asking for a review.</T>
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          type="button"
          disabled={
            !allowed ||
            busy ||
            dirty ||
            changedSelection ||
            draft.targetStale ||
            !["review", "incomplete"].includes(draft.status)
          }
          onClick={() => void request()}
        >
          {busy
            ? gt`Reviewing…`
            : selectedFailed
              ? gt`Retry knowledge review`
              : gt`Review selected evidence`}
        </Button>
        {latest?.status === "running" && (
          <Button type="button" size="sm" variant="ghost" onClick={read.refresh}>
            <T>Refresh</T>
          </Button>
        )}
      </div>
      {(error || read.error || cards.error) && (
        <p role="alert">{error || read.error || cards.error}</p>
      )}
      {history.length > 1 && (
        <label className="grid gap-1">
          <T>Review history</T>
          <select
            className="w-full rounded-md border bg-background px-2 py-1"
            value={latest?.id}
            onChange={(event) => setHistoryId(event.target.value)}
          >
            {history.map((r) => (
              <option key={r.id} value={r.id}>
                {new Date(r.startedAt).toLocaleString()} · {r.reviewedHash.slice(0, 8)}
                {r.stale ? ` · ${gt`Outdated evidence`}` : ""}
              </option>
            ))}
          </select>
        </label>
      )}
      {latest && (
        <div className="grid gap-1 rounded-md border p-2 text-sm">
          <p className="break-all text-muted-foreground">{latest.model}</p>
          {!sameReferences(latest.references, references) && (
            <p role="status" className="break-words">
              {latest.references.length
                ? gt`This review used a different selection of cards (${latest.references.map(referenceLabel).join(", ")}).`
                : gt`No additional cards were selected for this review.`}
            </p>
          )}
          {stale && (
            <strong>
              <T>Earlier evidence. Use this result for comparison only.</T>
            </strong>
          )}
          {latest.status === "running" && (
            <p role="status">
              <T>Another review of this evidence is in progress.</T>
            </p>
          )}
          {latest.status === "failed" && (
            <p role="status">
              <T>
                The model review could not finish. You can retry or continue reviewing the draft
                yourself.
              </T>
            </p>
          )}
          {latest.advice && (
            <>
              <strong>{labels[latest.advice.disposition]}</strong>
              <p>{latest.advice.rationale}</p>
              {!!latest.advice.suggestedBody && (
                <p className="whitespace-pre-wrap">{latest.advice.suggestedBody}</p>
              )}
              <p>{latest.advice.example}</p>
              {latest.advice.references.map((r) => (
                <details key={r.key + "@" + r.version}>
                  <summary className="cursor-pointer break-words">{referenceLabel(r)}</summary>
                  <code className="break-all text-xs text-muted-foreground">{r.key}</code>
                </details>
              ))}
            </>
          )}
        </div>
      )}
    </section>
  );
}
