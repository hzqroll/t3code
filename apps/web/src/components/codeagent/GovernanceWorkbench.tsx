import {
  CommandId,
  type EnvironmentId,
  type CodeAgentDevelopmentState,
  type CodeAgentKnowledgeCategory,
  type CodeAgentGovernanceCommand,
  type CodeAgentGovernanceState,
  type CodeAgentValidationReceipt,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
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
import {
  AssetDraft,
  knowledgeCategoryLabels,
  type KnowledgeRevision,
} from "./GovernanceAssetDraft";

import {
  DocumentExcerptField,
  HistoricalDocumentCapture,
  selectDocumentExcerpt,
  SelectableEvidenceText,
} from "./KnowledgeEvidenceFields";
import { KnowledgeCaptureEntry } from "./KnowledgeCaptureWorkbench";
type DevelopmentOutcomes =
  CodeAgentDevelopmentState["projects"][number]["requests"][number]["outcomes"];
type ProposalFocus = { readonly proposalId: string };
type Props = {
  focusedProposal?: ProposalFocus | undefined;
  env: EnvironmentId;
  requestId: string;
  routeVersion: number;
  route: "simple" | "full";
  disabled: boolean;
  outcomes: DevelopmentOutcomes;
  projectId?: string;
  captureSupported?: boolean;
  historicalRoutes?: readonly number[];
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
  capture,
}: {
  capture?: { environmentId: EnvironmentId; projectId: string } | undefined;
  stage: Doc["stage"];
  state: CodeAgentGovernanceState;
  send: Submit;
}) {
  const gt = useGT();
  const versions = state.documents.filter((d) => d.stage === stage);
  const doc = versions[0];
  const title = stage === "requirement" ? gt`Requirement` : gt`Technical design`;
  const [note, setNote] = useState("");
  const [marked, setMarked] = useState(false);
  const [excerpt, setExcerpt] = useState({ text: "", start: -1 });
  const selected = doc && selectDocumentExcerpt(doc.body, excerpt.text, excerpt.start);
  const captures = (d: Doc) =>
    capture && (
      <div className="grid gap-2">
        {(d.captureDraftIds ?? []).map((id) => (
          <KnowledgeCaptureEntry key={id} {...capture} draftId={id} />
        ))}
        {d.decision === "approve" && (
          <HistoricalDocumentCapture
            body={d.body}
            onCapture={(range) =>
              send({
                action: "capture-document",
                stage: d.stage,
                revision: d.revision,
                bodyHash: d.bodyHash,
                excerpt: range,
              })
            }
          />
        )}
      </div>
    );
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
          {capture && doc.decision === null ? (
            <SelectableEvidenceText body={doc.body} onPick={setExcerpt} />
          ) : (
            (!capture || doc.decision !== "approve") && (
              <pre className="whitespace-pre-wrap break-words">{doc.body}</pre>
            )
          )}
          {doc.note && <p>{doc.note}</p>}
          {doc.decision === "approve" && captures(doc)}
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
          {capture && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={marked}
                  onChange={(e) => setMarked(e.target.checked)}
                />{" "}
                <T>Capture a reusable conclusion with this approval</T>
              </label>
              {marked && (
                <DocumentExcerptField
                  body={doc.body}
                  text={excerpt.text}
                  onChange={(text) => setExcerpt({ text, start: -1 })}
                />
              )}
            </>
          )}
          <div className="flex gap-2">
            <Button
              size="sm"
              type="button"
              disabled={!!capture && marked && !selected}
              onClick={() =>
                send({
                  action: "decide-document",
                  ...ref,
                  decision: "approve",
                  note,
                  ...(capture && marked && selected ? { reusableConclusion: selected } : {}),
                })
              }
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
              {(!capture || d.decision !== "approve") && (
                <pre className="whitespace-pre-wrap">{d.body}</pre>
              )}
              <p>{d.note}</p>
              {captures(d)}
            </article>
          ))}
        </details>
      )}
    </section>
  );
}

function assetReference(scope: Proposal["scope"], key: string, version: number | null) {
  return version === null ? `${scope}/${key}` : `${scope}/${key}@${version}`;
}

export function KnowledgeCaptureDetails({
  content,
}: {
  content: Extract<Proposal["content"], { kind: "knowledge" }>;
}) {
  const { capture } = content;
  if (!capture) return null;
  return (
    <dl className="my-2 space-y-2">
      <div>
        <dt className="font-medium">
          <T>Decision this informs</T>
        </dt>
        <dd className="whitespace-pre-wrap break-words">{capture.decisionUse}</dd>
      </div>
      <div>
        <dt className="font-medium">
          <T>Applies when</T>
        </dt>
        <dd className="whitespace-pre-wrap break-words">{capture.applicability}</dd>
      </div>
      {capture.reviewWhen && (
        <div>
          <dt className="font-medium">
            <T>Review when</T>
          </dt>
          <dd className="whitespace-pre-wrap break-words">{capture.reviewWhen}</dd>
        </div>
      )}
    </dl>
  );
}

function AssetRecord({
  p,
  state,
  send,
  onRevise,
  focus,
}: {
  focus?: ProposalFocus | undefined;
  p: Proposal;
  state: CodeAgentGovernanceState;
  send: Submit;
  onRevise: (revision: KnowledgeRevision & { id: string }) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const knowledge = p.content.kind === "knowledge" ? p.content : undefined;
  const versions = p.historicalScope
    ? []
    : state.proposals.filter(
        (a) =>
          !a.historicalScope &&
          a.scope === p.scope &&
          a.key === p.key &&
          a.content.kind === p.content.kind,
      );
  const head = versions.reduce((n, a) => Math.max(n, a.version ?? 0), 0);
  const parent = versions.find((a) => a.version === p.baseVersion && a.version !== null);
  const comparison = state.comparisons.filter((c) => c.proposalId === p.id);
  const [note, setNote] = useState("");
  const [rows, setRows] = useState(2);
  const original = useRef<HTMLDetailsElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reveal and focus the original DOM record after a navigation from the knowledge library.
  useEffect(() => {
    const node = original.current;
    if (!node || !focus) return;
    for (
      let section: HTMLDetailsElement | null = node;
      section;
      section = section.parentElement?.closest("details") ?? null
    ) {
      section.open = true;
    }
    node.querySelector("summary")?.focus({ preventScroll: true });
    node.scrollIntoView({ block: "nearest" });
  }, [focus]);
  return (
    <details ref={original} className="rounded border p-2">
      <summary>
        <code className="break-all">{assetReference(p.scope, p.key, p.version)}</code>
        {p.version === null && <> · {gt`Proposal`}</>}
        {knowledge && (
          <>
            {" "}
            ·{" "}
            {knowledge.capture
              ? m(knowledgeCategoryLabels[knowledge.capture.category])
              : gt`Needs classification`}
          </>
        )}{" "}
        ·{" "}
        {p.status === "quarantined"
          ? gt`Quarantined`
          : p.decision === "approve"
            ? gt`Approved`
            : p.decision === "return"
              ? gt`Returned`
              : gt`Pending decision`}
      </summary>
      <p className="mt-2 break-all">{p.content.source}</p>
      <pre className="whitespace-pre-wrap break-words">{p.content.body}</pre>
      {knowledge && <KnowledgeCaptureDetails content={knowledge} />}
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
          {parent.content.kind === "knowledge" && (
            <KnowledgeCaptureDetails content={parent.content} />
          )}
        </details>
      )}
      {!p.historicalScope && p.decision === null && p.baseVersion !== head && (
        <p role="status">
          <T>
            A newer version was published. Compare the current release and propose against that
            version.
          </T>
        </p>
      )}
      {!p.historicalScope && p.content.kind === "policy" && !p.decision && !comparison.length && (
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
      {!p.historicalScope && (
        <label>
          <T>Decision note</T>
          <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} />
        </label>
      )}
      {!p.historicalScope && !p.decision && (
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
      {!p.historicalScope && knowledge && p.decision && (
        <Button
          size="sm"
          type="button"
          variant="outline"
          onClick={() =>
            onRevise({
              id: p.id,
              scope: p.scope,
              key: p.key,
              baseVersion: head,
              requiredCommit: p.requiredCommit,
              content: knowledge,
            })
          }
        >
          <T>Revise knowledge</T>
        </Button>
      )}
      {!p.historicalScope && p.version && p.version < head && p.status === "active" && (
        <Button
          size="sm"
          type="button"
          disabled={!note.trim()}
          onClick={() =>
            send({
              action: "restore-asset",
              proposalId: p.id,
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

function HistoricalDocuments({
  env,
  projectId,
  requestId,
  version,
}: {
  env: EnvironmentId;
  projectId: string;
  requestId: string;
  version: number;
}) {
  const m = useMessages();
  const q = useEnvironmentQuery(
    codeAgentGovernanceRead({ environmentId: env, input: { requestId, routeVersion: version } }),
    m,
  );
  const send = useAtomCommand(codeAgentGovernanceWrite, { reportFailure: false });
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const docs = q.data?.documents.filter((doc) => doc.decision === "approve") ?? [];
  return (
    <fieldset disabled={busy} className="grid gap-2">
      {(error || q.error) && <p role="alert">{error || q.error}</p>}
      {q.data && !docs.length && (
        <p>
          <T>This route has no approved document revisions.</T>
        </p>
      )}
      {docs.map((doc) => (
        <article key={doc.stage + doc.revision} className="grid gap-2 rounded-md border p-2">
          <strong>
            {doc.stage === "requirement" ? <T>Requirement</T> : <T>Technical design</T>} · r
            {doc.revision}
          </strong>
          {doc.captureDraftIds?.map((id) => (
            <KnowledgeCaptureEntry
              key={id}
              environmentId={env}
              projectId={projectId}
              draftId={id}
            />
          ))}
          <HistoricalDocumentCapture
            body={doc.body}
            onCapture={(range) => {
              setBusy(true);
              setError("");
              void send({
                environmentId: env,
                input: {
                  action: "capture-document",
                  commandId: CommandId.make(randomUUID()),
                  requestId,
                  routeVersion: version,
                  stage: doc.stage,
                  revision: doc.revision,
                  bodyHash: doc.bodyHash,
                  excerpt: range,
                },
              }).then((response) => {
                if (response._tag === "Failure")
                  setError(formatEnvironmentQueryError(response.cause, m));
                else q.refresh();
                setBusy(false);
              });
            }}
          />
        </article>
      ))}
    </fieldset>
  );
}

export function GovernanceWorkbench({
  env,
  requestId,
  routeVersion,
  route,
  disabled,
  outcomes,
  projectId,
  captureSupported,
  focusedProposal,
  historicalRoutes = [],
}: Props) {
  const m = useMessages();
  const [candidateSha, setCandidateSha] = useState("");
  const [historicalRoute, setHistoricalRoute] = useState<number | null>(null);
  const gt = useGT();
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
  const capture = captureSupported && projectId ? { environmentId: env, projectId } : undefined;
  const requirement = state?.documents.find((d) => d.stage === "requirement");
  const design = state?.documents.find((d) => d.stage === "design");
  return (
    <section className="grid gap-3 text-sm">
      {(error || query.error) && <p role="alert">{error ?? query.error}</p>}
      {state && (
        <fieldset disabled={disabled || pending} className="grid gap-3">
          {route === "full" && (
            <>
              <DocumentStage
                key={"requirement-" + requirement?.revision}
                stage="requirement"
                state={state}
                send={send}
                capture={capture}
              />
              {requirement?.decision === "approve" && (
                <DocumentStage
                  key={"design-" + design?.revision}
                  stage="design"
                  state={state}
                  send={send}
                  capture={capture}
                />
              )}
              {design?.decision === "approve" &&
                design.parentRequirement === requirement?.revision && (
                  <Button type="button" size="sm" onClick={launch}>
                    <T>Start author</T>
                  </Button>
                )}
            </>
          )}
          {capture && historicalRoutes.length > 0 && (
            <div className="grid gap-2">
              <label>
                <T>Approved documents from an earlier route</T>
                <select
                  value={historicalRoute ?? ""}
                  onChange={(e) =>
                    setHistoricalRoute(e.target.value ? Number(e.target.value) : null)
                  }
                  className="ms-2 rounded-md border bg-background px-2 py-1"
                >
                  <option value="">{gt`Select a route revision`}</option>
                  {historicalRoutes.map((v) => (
                    <option value={v} key={v}>
                      r{v}
                    </option>
                  ))}
                </select>
              </label>
              {historicalRoute && (
                <HistoricalDocuments
                  key={historicalRoute}
                  env={env}
                  projectId={capture.projectId}
                  requestId={requestId}
                  version={historicalRoute}
                />
              )}
            </div>
          )}
          <GovernanceAssets
            focusedProposal={focusedProposal}
            state={state}
            send={send}
            requestId={requestId}
            routeVersion={routeVersion}
            receipts={receipts.data ?? []}
            outcomes={outcomes}
            onCandidateChange={setCandidateSha}
          />
        </fieldset>
      )}
    </section>
  );
}

function focusDraftKey(input: HTMLInputElement | null) {
  input?.focus();
}

export function GovernanceAssets({
  focusedProposal,
  state,
  send,
  requestId,
  routeVersion,
  receipts,
  outcomes,
  onCandidateChange,
}: {
  focusedProposal?: ProposalFocus | undefined;
  state: CodeAgentGovernanceState;
  send: Submit;
  requestId: string;
  routeVersion: number;
  receipts: readonly CodeAgentValidationReceipt[];
  outcomes: DevelopmentOutcomes;
  onCandidateChange: (sha: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [revision, setRevision] = useState<(KnowledgeRevision & { id: string }) | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  const candidates = outcomes.flatMap(({ routeVersion: version, result }) =>
    version === routeVersion && result.outcome === "candidate" ? [result.candidate] : [],
  );
  const categoryOptions = Object.keys(knowledgeCategoryLabels) as CodeAgentKnowledgeCategory[];
  const searchText = search.trim();
  const isVersionedReference = /^(?:global|project)\/.+@\d+$/.test(searchText);
  const matches = (record: Pick<Proposal, "scope" | "key" | "version">, proposal?: Proposal) => {
    const reference = assetReference(record.scope, record.key, record.version);
    return (
      (isVersionedReference
        ? reference === searchText
        : reference.toLowerCase().includes(searchText.toLowerCase())) &&
      (!filter ||
        (proposal?.content.kind === "knowledge" &&
          (proposal.content.capture?.category ?? "unclassified") === filter))
    );
  };
  const proposalsById = new Map(state.proposals.map((p) => [p.id, p]));
  const proposals = state.proposals.filter(
    (p) => focusedProposal?.proposalId === p.id || matches(p, p),
  );
  const snapshot = state.snapshot.filter((entry) =>
    matches(entry, proposalsById.get(entry.proposalId)),
  );

  return (
    <details>
      <summary>
        <T>Knowledge, regression cases and verification policies</T>
      </summary>
      <div className="grid gap-3 py-2">
        <div hidden={revision !== null}>
          <AssetDraft
            {...{ send, requestId, routeVersion, receipts, candidates }}
            documents={state.documents}
          />
        </div>
        {revision && (
          <AssetDraft
            key={revision.id}
            {...{ send, requestId, routeVersion, receipts, candidates, revision }}
            documents={state.documents}
            draftKeyRef={focusDraftKey}
            onCancelRevision={() => setRevision(null)}
          />
        )}
        <search aria-label={gt`Find assets`} className="flex flex-wrap gap-2">
          <label>
            <T>Search asset keys or references</T>
            <Input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
          <label>
            <T>Filter by knowledge category</T>
            <select
              className="block max-w-full"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            >
              <option value="">{gt`All categories`}</option>
              <option value="unclassified">{gt`Needs classification`}</option>
              {categoryOptions.map((category) => (
                <option key={category} value={category}>
                  {m(knowledgeCategoryLabels[category])}
                </option>
              ))}
            </select>
          </label>
        </search>
        {proposals.map((p) => (
          <AssetRecord
            focus={focusedProposal?.proposalId === p.id ? focusedProposal : undefined}
            key={p.id}
            p={p}
            state={state}
            send={send}
            onRevise={setRevision}
          />
        ))}
        {(filter || search.trim()) && proposals.length === 0 && snapshot.length === 0 && (
          <p role="status">
            <T>No matching assets</T>
          </p>
        )}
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
              onChange={(e) => onCandidateChange(e.target.value)}
            >
              {state.candidates.map((c) => (
                <option key={c.repositoryId + c.sha} value={c.sha}>
                  {c.repositoryId} · {c.sha.slice(0, 12)}
                </option>
              ))}
            </select>
          </label>
        )}
        {snapshot.map((entry) => {
          const content = proposalsById.get(entry.proposalId)?.content;
          return (
            <article key={entry.generation + ":" + entry.proposalId}>
              <p>
                {entry.generation} ·{" "}
                <code>{assetReference(entry.scope, entry.key, entry.version)}</code> ·{" "}
                {entry.status === "active" ? gt`Active` : gt`Quarantined`}
                {content?.kind === "knowledge" && (
                  <>
                    {" "}
                    ·{" "}
                    {content.capture
                      ? m(knowledgeCategoryLabels[content.capture.category])
                      : gt`Needs classification`}
                  </>
                )}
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
                          · <T>Required commit, if applicable</T> <code>{a.requiredCommit}</code>
                        </>
                      )}
                    </p>
                  ))}
              {entry.generation === state.generation &&
                entry.status === "active" &&
                state.applicability.some(
                  (a) => a.proposalId === entry.proposalId && a.status === "applicable",
                ) &&
                content?.kind !== "policy" && (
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
                      if (content?.kind === "case") send({ action: "run-case", ...ref });
                      else
                        send({
                          action: "record-use",
                          ...ref,
                          citation: value(f, "citation"),
                          receiptId: null,
                        });
                    }}
                  >
                    {content?.kind === "case" ? (
                      <Button size="sm" type="submit">
                        <T>Execute pinned case</T>
                      </Button>
                    ) : (
                      <>
                        <label>
                          <T>Candidate artifact path or approved document revision</T>
                          <Input name="citation" placeholder={gt`For example, design@2`} required />
                        </label>
                        <Button size="sm" type="submit">
                          <T>Verify citation</T>
                        </Button>
                      </>
                    )}
                  </form>
                )}
            </article>
          );
        })}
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
  );
}
