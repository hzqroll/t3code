import {
  CommandId,
  type EnvironmentId,
  type CodeAgentGovernanceCommand,
  type CodeAgentGovernanceState,
  type CodeAgentValidationReceipt,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState, type FormEvent } from "react";
import { randomUUID } from "~/lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  codeAgentDevelopment,
  codeAgentDevelopmentWrite,
  codeAgentGovernanceRead,
  codeAgentGovernanceWrite,
  codeAgentValidationList,
} from "../../state/codeAgent";
import {
  formatEnvironmentQueryError,
  useEnvironmentQuery,
  useEnvironmentQueryRefresh,
} from "../../state/query";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

type Props = {
  env: EnvironmentId;
  requestId: string;
  routeVersion: number;
  route: "simple" | "full";
  disabled: boolean;
};
type Action = CodeAgentGovernanceCommand extends infer C
  ? C extends CodeAgentGovernanceCommand
    ? Omit<C, "requestId" | "routeVersion" | "commandId">
    : never
  : never;
type Submit = (a: Action) => void;
type Doc = CodeAgentGovernanceState["documents"][number];
type Proposal = CodeAgentGovernanceState["proposals"][number];
const parse = (e: FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  return new FormData(e.currentTarget);
};
const value = (data: FormData, key: string) => String(data.get(key) ?? "").trim();

function DocumentStage({
  stage,
  state,
  send,
}: {
  stage: Doc["stage"];
  state: CodeAgentGovernanceState;
  send: Submit;
}) {
  const gt = useGT();
  const versions = state.documents.filter((d) => d.stage === stage);
  const doc = versions[0];
  const title = stage === "requirement" ? gt`Requirement` : gt`Technical design`;
  const [note, setNote] = useState("");
  const ref = doc && { stage, revision: doc.revision, bodyHash: doc.bodyHash };
  return (
    <section className="grid gap-2">
      <h5 className="font-medium">{title}</h5>
      {doc && (
        <>
          <p>
            <T>Revision</T> {doc.revision} ·{" "}
            {doc.decision === "approve"
              ? gt`Approved`
              : doc.decision === "return"
                ? gt`Returned`
                : gt`Pending decision`}
          </p>
          <pre className="whitespace-pre-wrap break-words">{doc.body}</pre>
          {doc.note && <p>{doc.note}</p>}
        </>
      )}
      {(!doc || doc.decision === "return") && (
        <form
          key={doc?.revision ?? 0}
          className="grid gap-2"
          aria-label={title}
          onSubmit={(e) => {
            const data = parse(e);
            send({
              action: "revise-document",
              stage,
              expectedRevision: doc?.revision ?? 0,
              body: value(data, "body"),
            });
          }}
        >
          <label>
            <T>Revision text</T>
            <Textarea name="body" defaultValue={doc?.body ?? ""} required maxLength={32768} />
          </label>
          <Button size="sm" type="submit">
            <T>Submit revision</T>
          </Button>
        </form>
      )}
      {doc && ref && doc.decision === null && (
        <>
          {state.questions
            .filter((q) => q.stage === stage && q.revision === doc.revision)
            .map((q) => (
              <div key={q.id}>
                <p>{q.question}</p>
                {q.answer ? (
                  <p>{q.answer}</p>
                ) : (
                  <form
                    className="flex gap-2"
                    onSubmit={(e) =>
                      send({
                        action: "answer-question",
                        ...ref,
                        questionId: q.id,
                        answer: value(parse(e), "answer"),
                      })
                    }
                  >
                    <label>
                      <T>Answer</T>
                      <Input name="answer" required />
                    </label>
                    <Button size="sm" type="submit">
                      <T>Resolve question</T>
                    </Button>
                  </form>
                )}
              </div>
            ))}
          <form
            className="flex items-end gap-2"
            onSubmit={(e) =>
              send({ action: "raise-question", ...ref, question: value(parse(e), "question") })
            }
          >
            <label>
              <T>Open question</T>
              <Input name="question" required />
            </label>
            <Button size="sm" variant="outline" type="submit">
              <T>Raise question</T>
            </Button>
          </form>
          <label>
            <T>Decision note</T>
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} />
          </label>
          <div className="flex gap-2">
            <Button
              size="sm"
              type="button"
              onClick={() => send({ action: "decide-document", ...ref, decision: "approve", note })}
            >
              <T>Approve revision</T>
            </Button>
            <Button
              size="sm"
              type="button"
              variant="outline"
              disabled={!note.trim()}
              onClick={() => send({ action: "decide-document", ...ref, decision: "return", note })}
            >
              <T>Return for revision</T>
            </Button>
          </div>
        </>
      )}
      {versions.length > 1 && (
        <details>
          <summary>
            <T>Earlier revisions</T>
          </summary>
          {versions.slice(1).map((d) => (
            <article key={d.revision}>
              <strong>
                {d.revision} ·{" "}
                {d.decision === "approve"
                  ? gt`Approved`
                  : d.decision === "return"
                    ? gt`Returned`
                    : gt`Pending decision`}
              </strong>
              <pre className="whitespace-pre-wrap">{d.body}</pre>
              <p>{d.note}</p>
            </article>
          ))}
        </details>
      )}
    </section>
  );
}

function AssetDraft({
  send,
  receipts,
}: {
  send: Submit;
  receipts: readonly CodeAgentValidationReceipt[];
}) {
  const [kind, setKind] = useState<Proposal["content"]["kind"]>("knowledge");
  const gt = useGT();
  return (
    <form
      aria-label={gt`Propose an asset revision`}
      className="grid gap-2"
      onSubmit={(e) => {
        const f = parse(e);
        const body = value(f, "body"),
          source = value(f, "source");
        const trial = receipts.find((r) => r.id === value(f, "trial"));
        if (kind === "case" && !trial) return;
        const content =
          kind === "knowledge"
            ? { kind, body, source }
            : kind === "policy"
              ? { kind, body, source, rounds: Number(value(f, "rounds")) }
              : { kind, body, source, criterion: trial!.criterion, trialReceiptId: trial!.id };
        send({
          action: "propose-asset",
          scope: kind === "knowledge" && value(f, "scope") === "global" ? "global" : "project",
          key: value(f, "key"),
          baseVersion: Number(value(f, "base")),
          requiredCommit: value(f, "commit") || null,
          content,
        });
      }}
    >
      <label>
        <T>Asset type</T>
        <select
          className="block"
          value={kind}
          onChange={(e) => setKind(e.target.value as typeof kind)}
        >
          <option value="knowledge">{gt`Knowledge`}</option>
          <option value="case">{gt`Regression case`}</option>
          <option value="policy">{gt`Verification policy`}</option>
        </select>
      </label>
      {kind === "knowledge" && (
        <label>
          <T>Scope</T>
          <select name="scope" className="block">
            <option value="project">{gt`Project`}</option>
            <option value="global">{gt`Global`}</option>
          </select>
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <label>
          <T>Stable asset key</T>
          <Input name="key" required maxLength={200} />
        </label>
        <label>
          <T>Parent release</T>
          <Input type="number" name="base" required min={0} defaultValue={0} />
        </label>
      </div>
      <label>
        <T>Source and revision</T>
        <Input name="source" required />
      </label>
      <label>
        <T>Content and applicability</T>
        <Textarea name="body" required maxLength={32768} />
      </label>
      <label>
        <T>Required commit, if applicable</T>
        <Input name="commit" spellCheck={false} pattern="[0-9a-f]{40}|[0-9a-f]{64}" />
      </label>
      {kind === "case" && (
        <label>
          <T>Passing trial execution</T>
          <select className="block" required name="trial" defaultValue="">
            <option value="">{gt`Select execution`}</option>
            {receipts
              .filter((r) => r.status === "recorded")
              .map((r) => (
                <option key={r.id} value={r.id}>
                  {r.id} · {r.candidateSha.slice(0, 12)}
                </option>
              ))}
          </select>
        </label>
      )}
      {kind === "policy" && (
        <label>
          <T>Minimum complete rounds</T>
          <Input type="number" name="rounds" min={2} max={20} defaultValue={2} required />
        </label>
      )}
      <Button size="sm" type="submit" variant="outline">
        <T>Propose revision</T>
      </Button>
    </form>
  );
}

function AssetRecord({
  p,
  state,
  send,
}: {
  p: Proposal;
  state: CodeAgentGovernanceState;
  send: Submit;
}) {
  const gt = useGT();
  const versions = state.proposals.filter((a) => a.scope === p.scope && a.key === p.key);
  const head = versions.reduce((n, a) => Math.max(n, a.version ?? 0), 0);
  const parent = versions.find((a) => a.version === p.baseVersion && a.version !== null);
  const comparison = state.comparisons.filter((c) => c.proposalId === p.id);
  const [note, setNote] = useState("");
  const [rows, setRows] = useState(2);
  return (
    <details className="rounded border p-2">
      <summary>
        {p.scope}/{p.key} · {p.version ?? gt`Proposal`} ·{" "}
        {p.status === "quarantined"
          ? gt`Quarantined`
          : p.decision === "approve"
            ? gt`Approved`
            : p.decision === "return"
              ? gt`Returned`
              : gt`Pending decision`}
      </summary>
      <p className="mt-2 break-all">{p.content.source}</p>
      <pre className="whitespace-pre-wrap">{p.content.body}</pre>
      {p.requiredCommit && <code className="break-all">{p.requiredCommit}</code>}
      {p.content.kind === "case" && (
        <p>
          <T>Trial execution</T> · <code>{p.content.trialReceiptId}</code>
        </p>
      )}
      {p.content.kind === "policy" && (
        <p>
          <T>Minimum complete rounds</T> · {p.content.rounds}
        </p>
      )}
      {p.note && <p>{p.note}</p>}
      {parent && (
        <details>
          <summary>
            <T>Compare parent revision</T> {parent.version}
          </summary>
          <pre className="whitespace-pre-wrap">{parent.content.body}</pre>
          <p>{parent.content.source}</p>
        </details>
      )}
      {p.decision === null && p.baseVersion !== head && (
        <p role="status">
          <T>
            A newer version was published. Compare the current release and propose against that
            version.
          </T>
        </p>
      )}
      {p.content.kind === "policy" && !p.decision && !comparison.length && (
        <form
          className="grid gap-2"
          onSubmit={(e) => {
            const f = parse(e);
            const samples = Array.from({ length: rows }, (_, i) => ({
              receiptId: value(f, "id-" + i),
              expectedReady: value(f, "ready-" + i) === "yes",
              rationale: value(f, "reason-" + i),
            })).filter((s) => s.receiptId);
            send({ action: "compare-policy", proposalId: p.id, samples });
          }}
        >
          <h6>
            <T>Historical scenarios</T>
          </h6>
          {Array.from({ length: rows }, (_, i) => (
            <div key={i} className="flex flex-wrap items-end gap-2">
              <label>
                <T>Execution ID</T>
                <Input required={i === 0} name={"id-" + i} />
              </label>
              <label>
                <T>Expected outcome</T>
                <select name={"ready-" + i}>
                  <option value="no">{gt`Blocked`}</option>
                  <option value="yes">{gt`Ready`}</option>
                </select>
              </label>
              <label>
                <T>Reason</T>
                <Input required={i === 0} name={"reason-" + i} />
              </label>
            </div>
          ))}
          <Button size="sm" type="button" variant="outline" onClick={() => setRows(rows + 1)}>
            <T>Add scenario</T>
          </Button>
          <Button size="sm" type="submit">
            <T>Compare policies</T>
          </Button>
        </form>
      )}
      {comparison.length > 0 && (
        <ul>
          {comparison.map((c) => (
            <li key={c.receiptId}>
              {c.receiptId} · {c.rationale} ·{" "}
              {c.oldReady === c.expectedReady ? gt`Previously correct` : gt`Previously incorrect`} /{" "}
              {c.newReady === c.expectedReady ? gt`Now correct` : gt`Now incorrect`}
            </li>
          ))}
        </ul>
      )}
      <label>
        <T>Decision note</T>
        <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} />
      </label>
      {!p.decision && (
        <div className="flex gap-2">
          <Button
            size="sm"
            type="button"
            disabled={p.baseVersion !== head || (p.content.kind === "policy" && !comparison.length)}
            onClick={() =>
              send({
                action: "decide-asset",
                proposalId: p.id,
                contentHash: p.contentHash,
                decision: "approve",
                note,
              })
            }
          >
            <T>Publish revision</T>
          </Button>
          <Button
            variant="outline"
            size="sm"
            type="button"
            onClick={() =>
              send({
                action: "decide-asset",
                proposalId: p.id,
                contentHash: p.contentHash,
                decision: "return",
                note,
              })
            }
          >
            <T>Return proposal</T>
          </Button>
        </div>
      )}
      {p.version && p.version < head && p.status === "active" && (
        <Button
          size="sm"
          type="button"
          disabled={!note.trim()}
          onClick={() =>
            send({
              action: "restore-asset",
              scope: p.scope,
              key: p.key,
              version: p.version!,
              expectedVersion: head,
              note,
            })
          }
        >
          <T>Restore as new release</T>
        </Button>
      )}
      {p.version === head && p.content.kind === "case" && p.status === "active" && (
        <Button
          size="sm"
          type="button"
          disabled={!note.trim()}
          onClick={() =>
            send({
              action: "quarantine-case",
              scope: p.scope,
              key: p.key,
              expectedVersion: head,
              note,
            })
          }
        >
          <T>Quarantine case</T>
        </Button>
      )}
    </details>
  );
}

export function GovernanceWorkbench({ env, requestId, routeVersion, route, disabled }: Props) {
  const m = useMessages(),
    gt = useGT();
  const [candidateSha, setCandidateSha] = useState("");
  const query = useEnvironmentQuery(
    codeAgentGovernanceRead({
      environmentId: env,
      input: { requestId, routeVersion, ...(candidateSha ? { candidateSha } : {}) },
    }),
    m,
  );
  const receipts = useEnvironmentQuery(
    codeAgentValidationList({ environmentId: env, input: { requestId } }),
    m,
  );
  const development = useEnvironmentQueryRefresh(
    codeAgentDevelopment({ environmentId: env, input: {} }),
  );
  const sendCommand = useAtomCommand(codeAgentGovernanceWrite, { reportFailure: false });
  const start = useAtomCommand(codeAgentDevelopmentWrite, { reportFailure: false });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const state = query.isSuccess ? query.data : null;
  const send: Submit = (input) => {
    setPending(true);
    setError(null);
    void sendCommand({
      environmentId: env,
      input: { ...input, requestId, routeVersion, commandId: CommandId.make(randomUUID()) },
    })
      .then((response) => {
        if (response._tag === "Failure") setError(formatEnvironmentQueryError(response.cause, m));
        query.refresh();
        receipts.refresh();
      })
      .finally(() => setPending(false));
  };
  const launch = () => {
    setPending(true);
    setError(null);
    void start({
      environmentId: env,
      input: { action: "start-author", requestId, version: routeVersion },
    })
      .then((r) => {
        if (r._tag === "Failure") setError(formatEnvironmentQueryError(r.cause, m));
        else development.refresh();
      })
      .finally(() => setPending(false));
  };
  const requirement = state?.documents.find((d) => d.stage === "requirement");
  const design = state?.documents.find((d) => d.stage === "design");
  return (
    <section className="grid gap-3 text-sm">
      {(error || query.error) && <p role="alert">{error ?? query.error}</p>}
      {state && (
        <fieldset disabled={disabled || pending} className="grid gap-3">
          {route === "full" && (
            <>
              <DocumentStage stage="requirement" state={state} send={send} />
              {requirement?.decision === "approve" && (
                <DocumentStage stage="design" state={state} send={send} />
              )}
              {design?.decision === "approve" &&
                design.parentRequirement === requirement?.revision && (
                  <Button type="button" size="sm" onClick={launch}>
                    <T>Start author</T>
                  </Button>
                )}
            </>
          )}
          <details>
            <summary>
              <T>Knowledge, regression cases and verification policies</T>
            </summary>
            <div className="grid gap-3 py-2">
              <AssetDraft send={send} receipts={receipts.data ?? []} />
              {state.proposals.map((p) => (
                <AssetRecord key={p.id} p={p} state={state} send={send} />
              ))}
              <h5>
                <T>Asset snapshot</T> · {state.generation}
              </h5>
              <form
                onSubmit={(e) =>
                  send({
                    action: "refresh-snapshot",
                    expectedGeneration: state.generation,
                    note: value(parse(e), "reason"),
                  })
                }
              >
                <label>
                  <T>Reason for changing this baseline</T>
                  <Input name="reason" required />
                </label>
                <Button size="sm" type="submit">
                  <T>Adopt current releases</T>
                </Button>
              </form>
              {state.confirmations.map((c) => (
                <p key={c.generation}>
                  <T>Confirmed baseline</T> {c.generation} · {c.note} · {c.owner}
                </p>
              ))}
              {state.candidates.length > 0 && (
                <label>
                  <T>Candidate commit</T>
                  <select
                    className="block"
                    value={state.checkedCandidateSha ?? ""}
                    onChange={(e) => setCandidateSha(e.target.value)}
                  >
                    {state.candidates.map((c) => (
                      <option key={c.repositoryId + c.sha} value={c.sha}>
                        {c.repositoryId} · {c.sha.slice(0, 12)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {state.snapshot.map((entry) => (
                <article key={entry.generation + ":" + entry.proposalId}>
                  <p>
                    {entry.generation} ·{" "}
                    <code>
                      {entry.scope}/{entry.key}@{entry.version}
                    </code>{" "}
                    · {entry.status === "active" ? gt`Active` : gt`Quarantined`}
                  </p>
                  {entry.generation === state.generation &&
                    state.applicability
                      .filter((a) => a.proposalId === entry.proposalId)
                      .map((a) => (
                        <p key={a.proposalId}>
                          {a.status === "applicable"
                            ? gt`Ready`
                            : a.status === "quarantined"
                              ? gt`Quarantined`
                              : a.status === "missing-commit"
                                ? gt`Blocked`
                                : gt`Diagnostic`}
                          {a.requiredCommit && (
                            <>
                              {" "}
                              · <T>Required commit, if applicable</T>{" "}
                              <code>{a.requiredCommit}</code>
                            </>
                          )}
                        </p>
                      ))}
                  {entry.generation === state.generation &&
                    entry.status === "active" &&
                    state.applicability.some(
                      (a) => a.proposalId === entry.proposalId && a.status === "applicable",
                    ) &&
                    state.proposals.find((p) => p.id === entry.proposalId)?.content.kind !==
                      "policy" && (
                      <form
                        onSubmit={(e) => {
                          const f = parse(e);
                          const ref = {
                            scope: entry.scope,
                            key: entry.key,
                            version: entry.version,
                            generation: entry.generation,
                            candidateSha: state.checkedCandidateSha!,
                          };
                          if (
                            state.proposals.find((p) => p.id === entry.proposalId)?.content.kind ===
                            "case"
                          )
                            send({ action: "run-case", ...ref });
                          else
                            send({
                              action: "record-use",
                              ...ref,
                              citation: value(f, "citation"),
                              receiptId: null,
                            });
                        }}
                      >
                        {state.proposals.find((p) => p.id === entry.proposalId)?.content.kind ===
                        "case" ? (
                          <Button size="sm" type="submit">
                            <T>Execute pinned case</T>
                          </Button>
                        ) : (
                          <>
                            <label>
                              <T>Candidate artifact path or approved document revision</T>
                              <Input
                                name="citation"
                                placeholder={gt`For example, design@2`}
                                required
                              />
                            </label>
                            <Button size="sm" type="submit">
                              <T>Verify citation</T>
                            </Button>
                          </>
                        )}
                      </form>
                    )}
                </article>
              ))}
              {state.uses.map((u) => (
                <p key={[u.generation, u.scope, u.key, u.candidateSha, u.citation].join(":")}>
                  {u.scope}/{u.key}@{u.version} · {u.candidateSha.slice(0, 12)} · {u.citation} ·{" "}
                  {u.executionStatus === "recorded"
                    ? gt`Recorded`
                    : u.executionStatus === "diagnostic"
                      ? gt`Diagnostic`
                      : gt`Cited`}{" "}
                  {u.reason}
                </p>
              ))}
            </div>
          </details>
        </fieldset>
      )}
    </section>
  );
}
