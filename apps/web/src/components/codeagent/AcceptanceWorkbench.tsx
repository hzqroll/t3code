import {
  CommandId,
  type CodeAgentAcceptanceCommand,
  type CodeAgentAcceptanceReport,
  type CodeAgentCandidate,
  type CodeAgentDeliveryReport,
  type CodeAgentValidationRun,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState, type FormEvent } from "react";
import { randomUUID } from "~/lib/utils";
import {
  codeAgentAcceptanceRead,
  codeAgentAcceptanceWrite,
  codeAgentDeliveryReconcile,
  codeAgentDeliveryRead,
  codeAgentValidationImage,
  codeAgentValidationList,
} from "../../state/codeAgent";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  formatEnvironmentQueryError,
  useEnvironmentQuery,
  useEnvironmentQueryRefresh,
} from "../../state/query";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

import { receiptFinding, ReceiptFindingFields } from "./KnowledgeEvidenceFields";
import { KnowledgeCaptureEntry } from "./KnowledgeCaptureWorkbench";

type Criterion = CodeAgentValidationRun["criterion"];
type Run = (input: CodeAgentAcceptanceCommand) => void;
type Plan = NonNullable<CodeAgentAcceptanceReport["plan"]>;
const newId = () => CommandId.make(randomUUID());
const get = (data: FormData, key: string) => String(data.get(key) ?? "").trim();
const caption = "grid gap-1 text-sm";
function BaselineForm({
  requestId,
  routeVersion,
  candidate,
  state,
  run,
  disabled,
}: {
  requestId: string;
  routeVersion: number;
  candidate: CodeAgentCandidate;
  state: CodeAgentAcceptanceReport;
  run: Run;
  disabled: boolean;
}) {
  const gt = useGT();
  const [fields, setFields] = useState(() =>
    (state.plan?.conditions ?? [null]).map((criterion, index) => ({
      key: index,
      kind: criterion && "kind" in criterion ? "application" : "browser",
      criterion,
    })),
  );
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const conditions: Criterion[] = fields.map(({ key, kind }) =>
      kind === "application"
        ? { kind: "application", profileSha256: get(data, "profile" + key) }
        : {
            entry: get(data, "entry" + key),
            selector: get(data, "selector" + key),
            before: get(data, "before" + key),
            after: get(data, "after" + key),
            width: Number(data.get("width" + key)),
            height: Number(data.get("height" + key)),
            disableAfter: data.has("disable" + key),
          },
    );
    const plan: Plan = {
      routeVersion,
      candidateSha: candidate.sha,
      basis: get(data, "basis"),
      targetRounds: Number(data.get("rounds")),
      conditions,
    };
    run({
      action: "freeze",
      requestId,
      commandId: newId(),
      expectedBaseline: state.baselineId,
      plan,
    });
  };
  return (
    <form method="post" onSubmit={submit}>
      <fieldset disabled={disabled} className="space-y-3">
        <label className={caption}>
          <T>Acceptance basis</T>
          <Textarea name="basis" required maxLength={2000} defaultValue={state.plan?.basis} />
        </label>
        <label className={caption}>
          <T>Required consecutive rounds</T>
          <Input
            name="rounds"
            type="number"
            min={2}
            max={20}
            required
            defaultValue={state.plan?.targetRounds ?? 2}
          />
        </label>
        {fields.map(({ key, kind, criterion }, i) => {
          const browser = criterion && !("kind" in criterion) ? criterion : null;
          return (
            <fieldset key={key} className="grid gap-2 rounded border p-3">
              <legend>{gt`Condition ${i + 1}`}</legend>
              <label className={caption}>
                <T>Execution method</T>
                <select
                  value={kind}
                  onChange={(e) =>
                    setFields(
                      fields.map((f) => (f.key === key ? { ...f, kind: e.target.value } : f)),
                    )
                  }
                >
                  <option value="browser">{gt`Browser interaction`}</option>
                  <option value="application">{gt`Approved application profile`}</option>
                </select>
              </label>
              {kind === "application" ? (
                <label className={caption}>
                  <T>Approved profile SHA-256</T>
                  <Input
                    name={"profile" + key}
                    required
                    pattern="[a-f0-9]{64}"
                    defaultValue={criterion && "kind" in criterion ? criterion.profileSha256 : ""}
                  />
                </label>
              ) : (
                <>
                  <label className={caption}>
                    <T>Entry path</T>
                    <Input
                      required
                      name={"entry" + key}
                      defaultValue={browser?.entry ?? "/index.html"}
                    />
                  </label>
                  <label className={caption}>
                    <T>Button selector</T>
                    <Input required name={"selector" + key} defaultValue={browser?.selector} />
                  </label>
                  <label className={caption}>
                    <T>Initial button text</T>
                    <Input required name={"before" + key} defaultValue={browser?.before} />
                  </label>
                  <label className={caption}>
                    <T>Expected button text</T>
                    <Input required name={"after" + key} defaultValue={browser?.after} />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      name={"disable" + key}
                      defaultChecked={browser?.disableAfter ?? true}
                    />{" "}
                    <T>Button disabled after click</T>
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <label className={caption}>
                      <T>Viewport width</T>
                      <Input
                        required
                        type="number"
                        min={320}
                        max={2560}
                        name={"width" + key}
                        defaultValue={browser?.width ?? 1280}
                      />
                    </label>
                    <label className={caption}>
                      <T>Viewport height</T>
                      <Input
                        required
                        type="number"
                        min={200}
                        max={1440}
                        name={"height" + key}
                        defaultValue={browser?.height ?? 800}
                      />
                    </label>
                  </div>
                </>
              )}
              {fields.length > 1 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setFields(fields.filter((f) => f.key !== key))}
                >
                  <T>Remove condition</T>
                </Button>
              )}
            </fieldset>
          );
        })}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={fields.length >= 24}
          onClick={() =>
            setFields([
              ...fields,
              { key: Math.max(...fields.map((f) => f.key)) + 1, kind: "browser", criterion: null },
            ])
          }
        >
          <T>Add condition</T>
        </Button>{" "}
        <Button type="submit" size="sm">
          <T>Freeze acceptance baseline</T>
        </Button>
      </fieldset>
    </form>
  );
}
function ReceiptImage({ env, id, sha }: { env: EnvironmentId; id: string; sha: string }) {
  const gt = useGT();
  const q = useEnvironmentQuery(
    codeAgentValidationImage({ environmentId: env, input: { id } }),
    useMessages(),
  );
  return q.data?.sha256 === sha ? (
    <img
      src={"data:image/png;base64," + q.data.data}
      alt={gt`Recorded candidate screenshot`}
      className="max-h-96 max-w-full object-contain"
    />
  ) : (
    <p role="status">{q.error ?? gt`Loading evidence…`}</p>
  );
}
function Receipts({
  env,
  requestId,
  ids,
  capture,
}: {
  capture?:
    | {
        projectId: string;
        baselineId: string;
        reportHash: string;
        roundId: string;
        links: NonNullable<CodeAgentAcceptanceReport["captureDrafts"]>;
        run: Run;
        disabled: boolean;
      }
    | undefined;
  env: EnvironmentId;
  requestId: string;
  ids: readonly string[];
}) {
  const q = useEnvironmentQuery(
    codeAgentValidationList({ environmentId: env, input: { requestId } }),
    useMessages(),
  );
  if (q.error) return <p role="alert">{q.error}</p>;
  return (
    <ul>
      {q.data
        ?.filter((r) => ids.includes(r.id))
        .map((r) => (
          <li key={r.id}>
            <code>{r.id}</code>
            {" · "}
            {r.reason ?? r.status}
            {r.imageSha && <ReceiptImage env={env} id={r.id} sha={r.imageSha} />}
            {r.script && <pre className="whitespace-pre-wrap break-all">{r.script.output}</pre>}
            {capture && (
              <>
                {capture.links
                  .filter((l) => l.receiptId === r.id)
                  .map((l) => (
                    <KnowledgeCaptureEntry
                      key={l.draftId}
                      environmentId={env}
                      projectId={capture.projectId}
                      draftId={l.draftId}
                    />
                  ))}
                <details>
                  <summary className="cursor-pointer">
                    <T>Draft project knowledge from this receipt</T>
                  </summary>
                  <form
                    className="mt-2 grid gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      capture.run({
                        action: "capture-receipt",
                        requestId,
                        commandId: newId(),
                        baselineId: capture.baselineId,
                        reportHash: capture.reportHash,
                        finding: receiptFinding(
                          new FormData(e.currentTarget),
                          capture.roundId,
                          r.id,
                        ),
                      });
                    }}
                  >
                    {capture.links.some((link) => link.receiptId === r.id) && (
                      <p className="text-sm text-muted-foreground">
                        <T>
                          For the same input, you can fill a missing expected action on an untouched
                          draft. Open the linked draft to change a reviewed finding.
                        </T>
                      </p>
                    )}
                    <ReceiptFindingFields />
                    <Button size="sm" type="submit" variant="outline" disabled={capture.disabled}>
                      <T>Create or find knowledge draft</T>
                    </Button>
                  </form>
                </details>
              </>
            )}
          </li>
        ))}
    </ul>
  );
}
function DeliveryPanel({
  env,
  requestId,
  decisionId,
  disabled,
}: {
  env: EnvironmentId;
  requestId: string;
  decisionId: string;
  disabled: boolean;
}) {
  const m = useMessages(),
    input = { requestId, decisionId };
  const q = useEnvironmentQuery(codeAgentDeliveryRead({ environmentId: env, input }), m);
  const reconcile = useAtomCommand(codeAgentDeliveryReconcile, { reportFailure: false });
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [latest, setLatest] = useState<CodeAgentDeliveryReport | null>(null);
  const report = latest ?? q.data;
  return (
    <section className="space-y-2">
      <Button
        size="sm"
        disabled={busy || disabled}
        onClick={() => {
          setBusy(true);
          setError("");
          void reconcile({ environmentId: env, input })
            .then((r) => {
              if (r._tag === "Failure") setError(formatEnvironmentQueryError(r.cause, m));
              else {
                setLatest(r.value);
                q.refresh();
              }
            })
            .finally(() => setBusy(false));
        }}
      >
        <T>Reconcile delivery PRs</T>
      </Button>
      {(error || q.error) && <p role="alert">{error || q.error}</p>}
      {report && (
        <ul>
          {report.repositories.map((r) => (
            <li key={r.repositoryId}>
              {r.repository ?? r.repositoryId} · {r.status} {r.message}{" "}
              {r.pull && (
                <div className="grid gap-1">
                  <a href={r.pull.url} target="_blank" rel="noreferrer" className="underline">
                    {r.pull.repository}#{r.pull.number}
                  </a>
                  <code className="break-all">
                    {r.pull.sourceBranch} → {r.pull.targetBranch}
                  </code>
                  <code className="break-all">{r.pull.sourceSha}</code>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
export function AcceptanceWorkbench({
  env,
  requestId,
  routeVersion,
  candidate,
  disabled,
  projectId,
  captureSupported,
}: {
  projectId?: string;
  captureSupported?: boolean;
  env: EnvironmentId;
  requestId: string;
  routeVersion: number;
  candidate: CodeAgentCandidate;
  disabled: boolean;
}) {
  const gt = useGT(),
    m = useMessages();
  const [historyId, setHistoryId] = useState("");
  const [marked, setMarked] = useState(false);
  const q = useEnvironmentQuery(
    codeAgentAcceptanceRead({
      environmentId: env,
      input: { requestId, ...(historyId ? { baselineId: historyId } : {}) },
    }),
    m,
  );
  const receiptList = useEnvironmentQueryRefresh(
    codeAgentValidationList({ environmentId: env, input: { requestId } }),
  );
  const write = useAtomCommand(codeAgentAcceptanceWrite, { reportFailure: false });
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [show, setShow] = useState<string | null>(null);
  const run: Run = (input) => {
    if (busy || disabled) return;
    setBusy(true);
    setError("");
    void write({ environmentId: env, input })
      .then((r) => {
        if (r._tag === "Failure") setError(formatEnvironmentQueryError(r.cause, m));
        q.refresh();
        if (input.action === "run-round") receiptList.refresh();
      })
      .finally(() => setBusy(false));
  };
  const state = q.data;
  const unfinished = state?.rounds.find((r) => r.status === "incomplete");
  return (
    <section className="space-y-3 border-t pt-3">
      <h5 className="font-medium">
        <T>Candidate acceptance</T>
      </h5>
      {(q.error || error) && <p role="alert">{error || q.error}</p>}
      {state && (
        <>
          {captureSupported && !!state.earlierBaselines?.length && (
            <label className={caption}>
              <T>Acceptance report</T>
              <select
                value={historyId}
                onChange={(e) => {
                  setHistoryId(e.target.value);
                  setMarked(false);
                  setShow(null);
                }}
                className="rounded-md border bg-background px-2 py-1"
              >
                <option value="">{gt`Current baseline`}</option>
                {state.earlierBaselines.map((id) => (
                  <option value={id} key={id}>
                    {id}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!historyId && (
            <details key={state.baselineId ?? "new"} open={!state.plan || undefined}>
              <summary>{gt`Acceptance baseline`}</summary>
              <BaselineForm
                {...{ state, run, requestId, routeVersion, candidate }}
                disabled={disabled || busy}
              />
            </details>
          )}
          {state.baselineId && state.plan && (
            <>
              <p>{state.plan.basis}</p>
              <p>{gt`Valid rounds: ${state.validRounds} / ${state.plan.targetRounds}`}</p>
              {!!state.blockers.length && (
                <ul aria-label={gt`Acceptance blockers`}>
                  {Array.from(new Set(state.blockers)).map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              )}
              {!historyId && !state.decision && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || disabled}
                  onClick={() =>
                    run({
                      action: "run-round",
                      requestId,
                      baselineId: state.baselineId!,
                      commandId: unfinished ? CommandId.make(unfinished.id) : newId(),
                    })
                  }
                >
                  {unfinished ? gt`Resume unfinished round` : gt`Execute acceptance round`}
                </Button>
              )}
              <ol>
                {state.rounds.map((r) => (
                  <li key={r.id}>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (show !== r.id) receiptList.refresh();
                        setShow(show === r.id ? null : r.id);
                      }}
                    >
                      {gt`Round ${r.number}`} · {r.status}
                    </Button>
                    {show === r.id && (
                      <>
                        <p>{r.blockers.join(", ")}</p>
                        <Receipts
                          env={env}
                          requestId={requestId}
                          ids={r.receiptIds}
                          capture={
                            captureSupported && projectId && state.baselineId && state.reportHash
                              ? {
                                  projectId,
                                  baselineId: state.baselineId,
                                  reportHash: state.reportHash,
                                  roundId: r.id,
                                  links: state.captureDrafts ?? [],
                                  run,
                                  disabled: disabled || busy,
                                }
                              : undefined
                          }
                        />
                      </>
                    )}
                  </li>
                ))}
              </ol>
              {state.decision ? (
                <p>
                  {state.decision.decision} · {state.decision.note}
                </p>
              ) : (
                !historyId && (
                  <form
                    method="post"
                    className="space-y-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const data = new FormData(e.currentTarget);
                      const submitter = (e.nativeEvent as SubmitEvent).submitter;
                      if (
                        !(submitter instanceof HTMLButtonElement) ||
                        !state.baselineId ||
                        !state.reportHash
                      )
                        return;
                      const decision = submitter.value;
                      if (
                        decision !== "approve" &&
                        decision !== "return" &&
                        decision !== "request-evidence"
                      )
                        return;
                      const receiptId = get(data, "findingReceipt");
                      const round = state.rounds.find((r) => r.receiptIds.includes(receiptId));
                      if (marked && (!round || !get(data, "findingCondition"))) return;
                      run({
                        ...(marked && round
                          ? { reusableConclusion: receiptFinding(data, round.id, receiptId) }
                          : {}),
                        action: "decide",
                        requestId,
                        baselineId: state.baselineId,
                        reportHash: state.reportHash,
                        decision,
                        note: get(data, "note"),
                        commandId: newId(),
                      });
                    }}
                  >
                    <label className={caption}>
                      <T>Final review note</T>
                      <Textarea name="note" required maxLength={2000} />
                    </label>
                    {captureSupported &&
                      projectId &&
                      state.rounds.some((r) => r.receiptIds.length) && (
                        <>
                          <label>
                            <input
                              type="checkbox"
                              checked={marked}
                              onChange={(e) => setMarked(e.target.checked)}
                            />{" "}
                            <T>Capture a reusable finding with this decision</T>
                          </label>
                          {marked && <ReceiptFindingFields rounds={state.rounds} />}
                        </>
                      )}
                    <fieldset disabled={disabled || busy} className="flex flex-wrap gap-2">
                      <Button
                        type="submit"
                        size="sm"
                        value="approve"
                        disabled={!!state.blockers.length}
                      >
                        <T>Approve candidate</T>
                      </Button>
                      <Button type="submit" size="sm" variant="outline" value="request-evidence">
                        <T>Request evidence</T>
                      </Button>
                      <Button type="submit" size="sm" variant="outline" value="return">
                        <T>Return candidate</T>
                      </Button>
                    </fieldset>
                  </form>
                )
              )}
              {!historyId &&
                state.decision?.decision === "approve" &&
                state.decision.reportHash === state.reportHash &&
                !state.blockers.length && (
                  <DeliveryPanel
                    key={state.decision.id}
                    {...{ env, requestId, disabled }}
                    decisionId={state.decision.id}
                  />
                )}
            </>
          )}
        </>
      )}
      <Button type="button" variant="ghost" size="sm" onClick={q.refresh}>
        <T>Refresh</T>
      </Button>
    </section>
  );
}
