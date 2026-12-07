import {
  CodeAgentKnowledgeCategoriesByScope,
  type CodeAgentCandidate,
  type CodeAgentGovernanceCommand,
  type CodeAgentGovernanceState,
  type CodeAgentKnowledgeCapture,
  type CodeAgentKnowledgeCategory,
  type CodeAgentValidationReceipt,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState, type Ref } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

export const knowledgeCategoryLabels = {
  "troubleshooting-sop": msg("Troubleshooting SOP"),
  "verification-recovery": msg("Verification and recovery"),
  "domain-model": msg("Domain model"),
  "data-model": msg("Data model"),
  "business-rule": msg("Business rule"),
  "system-boundary": msg("System boundary"),
  "integration-contract": msg("Integration contract"),
  "acceptance-rule": msg("Acceptance rule"),
  "design-decision": msg("Design decision"),
  operations: msg("Project operations"),
} satisfies Record<CodeAgentKnowledgeCategory, string>;

type Proposal = CodeAgentGovernanceState["proposals"][number];
type Scope = Proposal["scope"];
type Knowledge = Extract<Proposal["content"], { kind: "knowledge" }>;
type Propose<Action extends "propose-asset" | "propose-knowledge"> = Omit<
  Extract<CodeAgentGovernanceCommand, { action: Action }>,
  "requestId" | "routeVersion" | "commandId"
>;

export type KnowledgeRevision = {
  scope: Scope;
  key: string;
  baseVersion: number;
  requiredCommit: string | null;
  content: Knowledge;
};

type Source = {
  id: string;
  label: string;
  citation: string;
  suggestion?: { body: string; capture: CodeAgentKnowledgeCapture };
};
const fieldValue = (data: FormData, key: string) => String(data.get(key) ?? "").trim();

export function AssetDraft({
  send,
  requestId,
  routeVersion,
  documents,
  receipts,
  candidates,
  revision,
  draftKeyRef,
  onCancelRevision,
}: {
  send: (action: Propose<"propose-asset"> | Propose<"propose-knowledge">) => void;
  requestId: string;
  routeVersion: number;
  documents: CodeAgentGovernanceState["documents"];
  receipts: readonly CodeAgentValidationReceipt[];
  candidates: readonly CodeAgentCandidate[];
  revision?: KnowledgeRevision;
  draftKeyRef?: Ref<HTMLInputElement>;
  onCancelRevision?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [kind, setKind] = useState<Proposal["content"]["kind"]>("knowledge");
  const [scope, setScope] = useState<Scope>(revision?.scope ?? "project");
  const [categories, setCategories] = useState<Partial<Record<Scope, CodeAgentKnowledgeCategory>>>(
    revision?.content.capture ? { [revision.scope]: revision.content.capture.category } : {},
  );
  const [sourceId, setSourceId] = useState("");
  const [source, setSource] = useState(revision?.content.source ?? "");
  const [body, setBody] = useState(revision?.content.body ?? "");
  const [decisionUse, setDecisionUse] = useState(revision?.content.capture?.decisionUse ?? "");
  const [applicability, setApplicability] = useState(
    revision?.content.capture?.applicability ?? "",
  );
  const [reviewWhen, setReviewWhen] = useState(revision?.content.capture?.reviewWhen ?? "");

  const routeRef = `request:${requestId}/route@${routeVersion}`;
  const sources: Source[] = documents
    .filter((doc) => doc.decision === "approve")
    .map(({ stage, revision, bodyHash }) => ({
      id: `${stage}@${revision}`,
      label:
        stage === "requirement"
          ? gt`Approved requirement @${{ revision }}`
          : gt`Approved technical design @${{ revision }}`,
      citation: `${routeRef} · ${stage}@${revision} · sha256:${bodyHash}`,
    }));
  for (const receipt of receipts) {
    if (
      receipt.status === "recorded" &&
      receipt.requestId === requestId &&
      receipt.routeVersion === routeVersion
    ) {
      sources.push({
        id: `execution:${receipt.id}`,
        label: gt`Successful execution ${{ receiptId: receipt.id }}`,
        citation: `${routeRef} · execution:${receipt.id} · round:${receipt.round} · candidate:${receipt.candidateSha}`,
      });
    }
  }
  for (const candidate of scope === "project" ? candidates : []) {
    for (const [index, suggestion] of (candidate.knowledgeSuggestions ?? []).entries()) {
      const number = index + 1;
      const category = m(knowledgeCategoryLabels[suggestion.capture.category]);
      const label = gt`Author suggestion ${{ number }} · ${{ category }}`;
      const excerpt = suggestion.body.split("\n", 1)[0]?.slice(0, 90);
      const identity = [label, candidate.repositoryId, candidate.sha.slice(0, 12)];
      sources.push({
        id: `author-suggestion:${candidate.repositoryId}:${candidate.sha}:${number}`,
        label: [...identity, ...(excerpt ? [excerpt] : [])].join(" · "),
        citation: `${routeRef} · repository:${candidate.repositoryId} · candidate:${candidate.sha} · knowledge-suggestion@${number}`,
        suggestion,
      });
    }
  }

  const selectedSource = sources.find((option) => option.id === sourceId);
  const allowedCategories = CodeAgentKnowledgeCategoriesByScope[scope];

  return (
    <form
      method="post"
      aria-label={gt`Propose an asset revision`}
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const base = {
          key: fieldValue(data, "key"),
          baseVersion: Number(fieldValue(data, "base")),
          requiredCommit: fieldValue(data, "commit") || null,
        };
        const written = { body: body.trim(), source: source.trim() };
        if (kind === "knowledge") {
          const category = allowedCategories.find((option) => option === categories[scope]);
          if (!category || !decisionUse.trim() || !applicability.trim()) return;
          send({
            ...base,
            action: "propose-knowledge",
            scope,
            content: {
              kind,
              ...written,
              capture: {
                category,
                decisionUse: decisionUse.trim(),
                applicability: applicability.trim(),
                ...(reviewWhen.trim() ? { reviewWhen: reviewWhen.trim() } : {}),
              },
            },
          });
        } else if (kind === "policy") {
          send({
            ...base,
            action: "propose-asset",
            scope: "project",
            content: { kind, ...written, rounds: Number(fieldValue(data, "rounds")) },
          });
        } else {
          const trial = receipts.find((r) => r.id === fieldValue(data, "trial"));
          if (!trial) return;
          send({
            ...base,
            action: "propose-asset",
            scope: "project",
            content: { kind, ...written, criterion: trial.criterion, trialReceiptId: trial.id },
          });
        }
      }}
    >
      <label>
        <T>Asset type</T>
        <select
          className="block max-w-full"
          value={kind}
          disabled={!!revision}
          onChange={(event) => setKind(event.target.value as typeof kind)}
        >
          <option value="knowledge">{gt`Knowledge`}</option>
          <option value="case">{gt`Regression case`}</option>
          <option value="policy">{gt`Verification policy`}</option>
        </select>
      </label>
      {kind === "knowledge" && (
        <>
          <div className="flex flex-wrap gap-2">
            <label>
              <T>Scope</T>
              <select
                className="block max-w-full"
                value={scope}
                disabled={!!revision}
                onChange={(event) =>
                  setScope(event.target.value === "global" ? "global" : "project")
                }
              >
                <option value="project">{gt`Project knowledge`}</option>
                <option value="global">{gt`General knowledge`}</option>
              </select>
            </label>
            <label>
              <T>Knowledge category</T>
              <select
                className="block max-w-full"
                required
                value={categories[scope] ?? ""}
                onChange={(event) => {
                  const category = allowedCategories.find(
                    (option) => option === event.target.value,
                  );
                  if (category) setCategories({ ...categories, [scope]: category });
                }}
              >
                <option value="" disabled>{gt`Select a category`}</option>
                {allowedCategories.map((category) => (
                  <option key={category} value={category}>
                    {m(knowledgeCategoryLabels[category])}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {sources.length > 0 && (
            <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-0">
                <T>Draft from evidence</T>
                <select
                  className="block max-w-full"
                  value={selectedSource?.id ?? ""}
                  onChange={(event) => setSourceId(event.target.value)}
                >
                  <option value="">{gt`Select a source`}</option>
                  {sources.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!selectedSource}
                onClick={() => {
                  if (!selectedSource) return;
                  setSource(selectedSource.citation);
                  if (selectedSource.suggestion) {
                    const { body, capture } = selectedSource.suggestion;
                    setBody(body);
                    setCategories({ ...categories, project: capture.category });
                    setDecisionUse(capture.decisionUse);
                    setApplicability(capture.applicability);
                    setReviewWhen(capture.reviewWhen ?? "");
                  }
                }}
              >
                {selectedSource?.suggestion ? (
                  <T>Draft from author suggestion</T>
                ) : (
                  <T>Use selected source</T>
                )}
              </Button>
            </div>
          )}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <label>
          <T>Stable asset key</T>
          <Input
            ref={draftKeyRef}
            name="key"
            required
            maxLength={200}
            defaultValue={revision?.key}
            readOnly={!!revision}
          />
        </label>
        <label>
          <T>Parent release</T>
          <Input
            type="number"
            name="base"
            required
            min={0}
            defaultValue={revision?.baseVersion ?? 0}
            readOnly={!!revision}
          />
        </label>
      </div>
      <label>
        <T>Source and revision</T>
        <Input
          name="source"
          required
          maxLength={32768}
          value={source}
          onChange={(event) => setSource(event.target.value)}
        />
      </label>
      <label>
        {kind === "knowledge" ? <T>Reusable guidance</T> : <T>Content and applicability</T>}
        <Textarea
          name="body"
          required
          maxLength={32768}
          value={body}
          onChange={(event) => setBody(event.target.value)}
        />
      </label>
      {kind === "knowledge" && (
        <>
          <label>
            <T>Decision this informs</T>
            <Textarea
              required
              name="decisionUse"
              maxLength={2000}
              value={decisionUse}
              onChange={(event) => setDecisionUse(event.target.value)}
            />
          </label>
          <label>
            <T>Applies when</T>
            <Textarea
              required
              name="applicability"
              maxLength={2000}
              value={applicability}
              onChange={(event) => setApplicability(event.target.value)}
            />
          </label>
          <label>
            <T>Review when (optional)</T>
            <Textarea
              name="reviewWhen"
              maxLength={2000}
              value={reviewWhen}
              onChange={(event) => setReviewWhen(event.target.value)}
            />
          </label>
        </>
      )}
      <label>
        <T>Required commit, if applicable</T>
        <Input
          name="commit"
          defaultValue={revision?.requiredCommit ?? ""}
          spellCheck={false}
          pattern="[0-9a-f]{40}|[0-9a-f]{64}"
        />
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
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="submit" variant="outline">
          <T>Propose revision</T>
        </Button>
        {revision && (
          <Button size="sm" type="button" variant="ghost" onClick={onCancelRevision}>
            <T>Cancel revision</T>
          </Button>
        )}
      </div>
    </form>
  );
}
