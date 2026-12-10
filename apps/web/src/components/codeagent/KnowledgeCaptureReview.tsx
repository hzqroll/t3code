import {
  capturePreviewBody,
  CodeAgentCaptureContent,
  CodeAgentKnowledgeCategoriesByScope,
  CommandId,
  type CodeAgentCaptureCommand,
  type CodeAgentCaptureDraft,
  type CodeAgentCaptureVersion,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  captureScratchKey,
  changedCaptureFields,
  readScratch,
  storeScratch,
} from "./knowledgeCaptureScratch";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { RegistryContext } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useContext, useRef, useState, type RefObject } from "react";

import { randomUUID } from "~/lib/utils";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  codeAgentChatExcerpt,
  codeAgentCaptureWrite,
  codeAgentCaptureReceipt,
  codeAgentKnowledgePublished,
} from "../../state/codeAgent";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useEnvironmentSessionId } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Sheet, SheetDescription, SheetPopup, SheetTitle } from "../ui/sheet";
import { Textarea } from "../ui/textarea";
import { knowledgeCategoryLabels } from "./GovernanceAssetDraft";
import { KnowledgeCaptureAssist } from "./KnowledgeCaptureAssist";
import { captureCardLabels } from "./KnowledgeCaptureCardLabel";

type CommandBody = CodeAgentCaptureCommand extends infer C
  ? C extends CodeAgentCaptureCommand
    ? Omit<C, "commandId" | "projectId" | "draftId" | "expectedRevision">
    : never
  : never;

const label = "grid gap-1 text-sm";
const copy = "whitespace-pre-wrap break-words [overflow-wrap:anywhere]";

export function CaptureVersionDetails({ value }: { value: CodeAgentCaptureVersion }) {
  const m = useMessages();
  const { content, requiredCommit } = value;
  return (
    <div className="min-w-0 space-y-3 text-sm">
      <p className="break-words font-medium">{value.title}</p>
      <p className={copy}>{content.body}</p>
      <code className="break-all text-xs text-muted-foreground">{value.key}</code>
      <dl className="grid gap-2">
        {content.capture && (
          <>
            <div>
              <dt className="text-muted-foreground">
                <T>Knowledge category</T>
              </dt>
              <dd>{m(knowledgeCategoryLabels[content.capture.category])}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                <T>Applies when</T>
              </dt>
              <dd className={copy}>{content.capture.applicability}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                <T>Decision this informs</T>
              </dt>
              <dd className={copy}>{content.capture.decisionUse}</dd>
            </div>
            {content.capture.reviewWhen && (
              <div>
                <dt className="text-muted-foreground">
                  <T>Review when</T>
                </dt>
                <dd className={copy}>{content.capture.reviewWhen}</dd>
              </div>
            )}
          </>
        )}
        <div>
          <dt className="text-muted-foreground">
            <T>Source visible to project members</T>
          </dt>
          <dd className={copy}>{content.source}</dd>
        </div>
        {requiredCommit && (
          <div>
            <dt className="text-muted-foreground">
              <T>Required commit</T>
            </dt>
            <dd>
              <code className="break-all">{requiredCommit}</code>
            </dd>
          </div>
        )}
        {value.approvedBy && (
          <div>
            <dt className="text-muted-foreground">
              <T>Approved by</T>
            </dt>
            <dd className={copy}>{value.approvedBy}</dd>
          </div>
        )}
        {value.approvedAt != null && (
          <div>
            <dt className="text-muted-foreground">
              <T>Approval time</T>
            </dt>
            <dd>
              <time dateTime={new Date(value.approvedAt).toISOString()}>
                {new Date(value.approvedAt).toLocaleString()}
              </time>
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

export function CaptureSheet({
  title,
  description,
  children,
  footer,
  close,
  focusRef,
  busy = false,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  close: () => void;
  focusRef: RefObject<HTMLElement | null>;
  busy?: boolean;
}) {
  const gt = useGT();
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <SheetPopup
        className="h-full max-sm:w-full max-sm:max-w-none sm:max-w-xl"
        showCloseButton={false}
        finalFocus={() => focusRef.current ?? false}
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <SheetTitle>{title}</SheetTitle>
            {description && <SheetDescription>{description}</SheetDescription>}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={close}
            aria-label={gt`Back`}
          >
            <T>Back</T>
          </Button>
        </header>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>
        {footer && (
          <footer className="shrink-0 border-t pb-safe">
            <div className="space-y-2 px-4 py-3 sm:px-5">{footer}</div>
          </footer>
        )}
      </SheetPopup>
    </Sheet>
  );
}

function PrivateChatEvidence({
  environmentId,
  draft,
}: {
  environmentId: EnvironmentId;
  draft: CodeAgentCaptureDraft;
}) {
  const m = useMessages();
  const [show, setShow] = useState(false);
  const evidence = useEnvironmentQuery(
    show
      ? codeAgentChatExcerpt({
          environmentId,
          input: { projectId: draft.projectId, draftId: draft.id },
        })
      : null,
    m,
  );
  return (
    <details onToggle={(e) => setShow(e.currentTarget.open)}>
      <summary className="cursor-pointer text-sm">
        <T>Review the original chat excerpt</T>
      </summary>
      {show && (
        <div className="mt-2 text-sm">
          {evidence.error ? (
            <p role="alert">{evidence.error}</p>
          ) : evidence.data ? (
            <p className={copy}>{evidence.data}</p>
          ) : evidence.isSuccess ? (
            <p>
              <T>
                The original message is unavailable. Confirm the shared rule using your project
                evidence.
              </T>
            </p>
          ) : (
            <p role="status">
              <T>Loading…</T>
            </p>
          )}
        </div>
      )}
    </details>
  );
}

function HandledWithLocalEdits({
  content,
  original,
  close,
  discard,
  focusRef,
}: {
  content: CodeAgentCaptureContent;
  original: CodeAgentCaptureContent;
  close: () => void;
  discard: () => void;
  focusRef: RefObject<HTMLElement | null>;
}) {
  const gt = useGT(),
    m = useMessages();
  const [leaving, setLeaving] = useState(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => textRef.current?.select(),
  });
  const fields: Record<keyof CodeAgentCaptureContent, string> = {
    title: gt`Card title`,
    category: gt`Knowledge category`,
    body: gt`Content to publish`,
    source: gt`Source visible to project members`,
    applicability: gt`Applies when`,
    decisionUse: gt`Decision this informs`,
    expectedAction: gt`Expected action for this case`,
    requiredCommit: gt`Required commit`,
    reviewWhen: gt`Review when`,
  };
  const text = changedCaptureFields(content, original)
    .map(
      (key) =>
        `${fields[key]}\n${(key === "category" ? m(knowledgeCategoryLabels[content.category]) : content[key]) || gt`None`}`,
    )
    .join("\n\n");
  return (
    <CaptureSheet
      title={gt`This draft was handled on another device.`}
      close={() => setLeaving(true)}
      focusRef={focusRef}
      footer={
        <>
          {leaving && (
            <p role="status">
              <T>Discard local edits?</T>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => copyToClipboard(text, undefined)}>
              {isCopied ? <T>Copied</T> : <T>Copy</T>}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                discard();
                if (leaving) close();
              }}
            >
              <T>Discard local edits</T>
            </Button>
            {leaving && (
              <Button size="sm" variant="ghost" onClick={() => setLeaving(false)}>
                <T>Cancel</T>
              </Button>
            )}
          </div>
        </>
      }
    >
      <label className={label}>
        <T>Unsaved changes</T>
        <Textarea readOnly ref={textRef} rows={8} value={text} />
      </label>
    </CaptureSheet>
  );
}

export function KnowledgeCaptureReview(props: {
  environmentId: EnvironmentId;
  draft: CodeAgentCaptureDraft;
  close: () => void;
  changed: (draft: CodeAgentCaptureDraft) => void;
  refresh: () => void;
  focusRef: RefObject<HTMLElement | null>;
  children: React.ReactNode;
}) {
  const session = useEnvironmentSessionId(props.environmentId);
  const key = captureScratchKey(
    props.environmentId,
    session,
    props.draft.projectId,
    props.draft.id,
  );
  return <ReviewEditor key={key ?? props.draft.id} {...props} scratchKey={key} />;
}

function ReviewEditor({
  environmentId,
  draft,
  close,
  changed,
  refresh,
  focusRef,
  scratchKey,
  children,
}: {
  environmentId: EnvironmentId;
  draft: CodeAgentCaptureDraft;
  close: () => void;
  changed: (draft: CodeAgentCaptureDraft) => void;
  refresh: () => void;
  focusRef: RefObject<HTMLElement | null>;
  scratchKey: string | null;
  children: React.ReactNode;
}) {
  const m = useMessages();
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const write = useAtomCommand(codeAgentCaptureWrite, { reportFailure: false });
  const handled = draft.status !== "review" && draft.status !== "incomplete";
  const vault = useEnvironmentQuery(
    handled
      ? null
      : codeAgentKnowledgePublished({ environmentId, input: { projectId: draft.projectId } }),
    m,
  );
  const [start] = useState(() => readScratch(scratchKey));
  const [content, setContent] = useState(start?.content ?? draft.content);
  const [original, setOriginal] = useState(start?.original ?? draft.content);
  const [revision, setRevision] = useState(start?.revision ?? draft.revision);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState(draft.baseVersion ? draft.key : "");
  const lastCommand = useRef<{ input: string; id: CommandId } | null>(null);
  const cards = vault.data?.available.filter((card) => card.scope === "project") ?? [];
  const cardLabels = captureCardLabels(cards);
  const target = cards.find((card) => card.key === selected);
  const initialTarget = cards.find((card) => card.key === draft.key);
  const stale = revision !== draft.revision;
  const edited = changedCaptureFields(content, draft.content).length > 0;
  const acceptance = draft.source.kind === "acceptance" && !!draft.source.condition;
  const preview = capturePreviewBody(draft.source, content, draft.base);
  const needsConfirmation = acceptance || draft.source.kind === "chat";
  const invalid =
    !content.title.trim() ||
    !content.applicability.trim() ||
    !content.decisionUse.trim() ||
    !content.source.trim() ||
    !preview.trim() ||
    preview.length > 32_768 ||
    (draft.source.kind === "acceptance" &&
      (!draft.source.condition?.trim() ||
        !draft.source.actual?.trim() ||
        !content.expectedAction?.trim()));
  const targetMoved =
    draft.targetStale || (initialTarget && initialTarget.version !== draft.baseVersion);
  const selectingTarget = selected !== (draft.baseVersion ? draft.key : "");
  const canApprove =
    !busy &&
    !stale &&
    !targetMoved &&
    !selectingTarget &&
    !invalid &&
    (!needsConfirmation || confirmed);

  function change(next: CodeAgentCaptureContent) {
    setContent(next);
    setConfirmed(false);
    setError(null);
    storeScratch(scratchKey, next, revision, original);
  }

  async function send(current: CodeAgentCaptureDraft, action: CommandBody) {
    const input = {
      ...action,
      projectId: current.projectId,
      draftId: current.id,
      expectedRevision: current.revision,
    };
    const signature = JSON.stringify(input);
    if (lastCommand.current?.input !== signature)
      lastCommand.current = { input: signature, id: CommandId.make(randomUUID()) };
    const commandId = lastCommand.current.id;
    const result = await write({ environmentId, input: { ...input, commandId } });
    let value: CodeAgentCaptureDraft;
    if (result._tag === "Failure") {
      const receipt = codeAgentCaptureReceipt({
        environmentId,
        input: { projectId: draft.projectId, commandId },
      });
      registry.refresh(receipt);
      const recovered = await Effect.runPromise(
        AtomRegistry.getResult(registry, receipt, { suspendOnWaiting: true }).pipe(
          Effect.timeout("10 seconds"),
          Effect.orElseSucceed(() => null),
        ),
      );
      if (!recovered) {
        setError(formatEnvironmentQueryError(result.cause, m));
        refresh();
        vault.refresh();
        return null;
      }
      value = recovered;
    } else value = result.value;
    lastCommand.current = null;
    changed(value);
    setRevision(value.revision);
    setOriginal(value.content);
    return value;
  }

  async function run(action: "save" | "approve" | "ignore" | "target" | "cover") {
    if (busy || stale || (action === "approve" && !canApprove)) return;
    setError(null);
    setBusy(true);
    const saved = edited ? await send(draft, { action: "edit", content }) : draft;
    if (!saved) {
      setBusy(false);
      return;
    }
    storeScratch(scratchKey, null, saved.revision, saved.content);
    if (action === "save") {
      setBusy(false);
      close();
      return;
    }
    let result: CodeAgentCaptureDraft | null = null;
    if (action === "approve") {
      if (saved.previewBody !== preview) {
        setContent(saved.content);
        setConfirmed(false);
        setError(gt`The host updated the preview. Review the new content before publishing.`);
        setBusy(false);
        return;
      }
      result = await send(saved, {
        action: "approve",
        reviewedHash: saved.reviewedHash,
        confirm: true,
      });
    } else if (action === "ignore") result = await send(saved, { action: "ignore" });
    else if (action === "cover" && target)
      result = await send(saved, { action: "cover", key: target.key, baseVersion: target.version });
    else if (action === "target")
      result = await send(saved, {
        action: "target",
        key: target?.key ?? null,
        baseVersion: target?.version ?? 0,
      });
    setBusy(false);
    if (result && action === "target") {
      setContent(result.content);
      setSelected(result.baseVersion ? result.key : "");
      setConfirmed(false);
    } else if (result) close();
  }

  function back() {
    if (busy) return;
    if (edited && !stale && !error) void run("save");
    else close();
  }
  function reconcile(keep: boolean) {
    const localChanges = Object.fromEntries(
      changedCaptureFields(content, original).map((key) => [key, content[key]]),
    );
    const next = keep ? { ...draft.content, ...localChanges } : draft.content;
    setOriginal(draft.content);
    setContent(next);
    setRevision(draft.revision);
    setConfirmed(false);
    setError(null);
    setSelected(draft.baseVersion ? draft.key : "");
    storeScratch(scratchKey, keep ? next : null, draft.revision, draft.content);
  }

  if (handled) {
    if (draft.writeback === "unavailable") return children;
    if (changedCaptureFields(content, original).length === 0) return children;
    return (
      <HandledWithLocalEdits
        content={content}
        original={original}
        close={close}
        focusRef={focusRef}
        discard={() => {
          storeScratch(scratchKey, null, draft.revision, draft.content);
          setContent(draft.content);
          setOriginal(draft.content);
        }}
      />
    );
  }

  return (
    <CaptureSheet
      title={gt`Review knowledge draft`}
      description={draft.content.title}
      close={back}
      focusRef={focusRef}
      busy={busy}
      footer={
        <>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {stale && (
            <p role="status" className="text-xs">
              <T>The draft changed on the host. Compare the edits before continuing.</T>
            </p>
          )}
          {targetMoved && (
            <p role="status" className="text-xs">
              <T>
                The approved version changed. Review the current card and select the target again.
              </T>
            </p>
          )}
          {invalid && (
            <p className="text-xs text-muted-foreground">
              <T>Complete the rule, applicability, decision and shared source before publishing.</T>
            </p>
          )}
          {selectingTarget && (
            <p className="text-xs text-muted-foreground">
              <T>Apply the selected target before publishing.</T>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              disabled={!canApprove}
              onClick={() => void run("approve")}
            >{gt`Approve and publish v${{ version: draft.baseVersion + 1 }}`}</Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || stale}
              onClick={() => void run("save")}
            >
              <T>Save for later</T>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy || stale}
              onClick={() => void run("ignore")}
            >
              <T>Ignore this suggestion</T>
            </Button>
          </div>
        </>
      }
    >
      <fieldset className="min-w-0 space-y-4" disabled={busy}>
        {stale && (
          <section className="space-y-2 rounded-md border p-3">
            <h4 className="font-medium">
              <T>Updated draft on host</T>
            </h4>
            <p className={copy}>{draft.content.title}</p>
            <p className={copy}>{draft.previewBody}</p>
            <p className={copy}>
              {draft.content.applicability} · {draft.content.decisionUse}
            </p>
            <p className={copy}>
              <T>Source visible to project members</T> · {draft.content.source}
            </p>
            <p className={copy}>
              {m(knowledgeCategoryLabels[draft.content.category])}
              {draft.content.reviewWhen && <> · {draft.content.reviewWhen}</>}
              {draft.content.requiredCommit && <> · {draft.content.requiredCommit}</>}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => reconcile(true)}>
                <T>Keep my edits against this revision</T>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => reconcile(false)}>
                <T>Use host edits</T>
              </Button>
            </div>
          </section>
        )}
        {draft.source.summary && (
          <div className="space-y-1">
            <h4 className="font-medium">
              <T>Source evidence</T>
            </h4>
            <p className={copy}>{draft.source.summary}</p>
          </div>
        )}
        {draft.source.kind === "chat" && (
          <PrivateChatEvidence environmentId={environmentId} draft={draft} />
        )}
        {draft.base && (
          <details>
            <summary className="cursor-pointer text-sm font-medium">{gt`Reviewed baseline v${{ version: draft.base.version }}`}</summary>
            <div className="mt-2">
              <CaptureVersionDetails value={draft.base} />
            </div>
          </details>
        )}
        {(cards.length > 0 || draft.baseVersion > 0 || draft.targetStale) && (
          <details open={targetMoved ? true : undefined}>
            <summary className="cursor-pointer text-sm font-medium">
              <T>Match an existing card</T>
            </summary>
            <div className="mt-2 space-y-2">
              <Select
                value={selected}
                onValueChange={(val) => {
                  if (val !== null) {
                    setSelected(val);
                    setConfirmed(false);
                  }
                }}
                items={[
                  { value: "", label: gt`Create a new card` },
                  ...Array.from(cardLabels, ([value, label]) => ({ value, label })),
                ]}
              >
                <SelectTrigger aria-label={gt`Target knowledge card`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="">
                    <T>Create a new card</T>
                  </SelectItem>
                  {cards.map((card) => (
                    <SelectItem key={card.key} value={card.key}>
                      {cardLabels.get(card.key)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {target && (
                <div className="space-y-1">
                  <p className={copy}>{target.content.body}</p>
                  <code className="break-all text-xs text-muted-foreground">{target.key}</code>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={
                    busy || stale || (!!selected && !target) || (!selectingTarget && !targetMoved)
                  }
                  onClick={() => void run("target")}
                >
                  <T>Use this target</T>
                </Button>
                {target && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy || stale}
                    onClick={() => void run("cover")}
                  >
                    <T>Already covered by this version</T>
                  </Button>
                )}
              </div>
            </div>
          </details>
        )}
        <label className={label}>
          <T>Card title</T>
          <Input
            value={content.title}
            maxLength={2000}
            onChange={(e) => change({ ...content, title: e.target.value })}
          />
        </label>
        <div className={label}>
          <span>
            <T>Knowledge category</T>
          </span>
          <Select
            value={content.category}
            onValueChange={(val) => {
              if (val) change({ ...content, category: val });
            }}
            items={CodeAgentKnowledgeCategoriesByScope.project.map((value) => ({
              value,
              label: m(knowledgeCategoryLabels[value]),
            }))}
          >
            <SelectTrigger aria-label={gt`Knowledge category`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {CodeAgentKnowledgeCategoriesByScope.project.map((value) => (
                <SelectItem key={value} value={value}>
                  {m(knowledgeCategoryLabels[value])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        {acceptance ? (
          <>
            <div className="space-y-1 rounded-md border p-3 text-sm">
              <p>
                <T>Counterexample input</T>
              </p>
              <p className={copy}>{draft.source.condition}</p>
              <p>
                <T>Observed behavior</T>
              </p>
              <p className={copy}>{draft.source.actual}</p>
            </div>
            <label className={label}>
              <T>Expected action for this case</T>
              <Textarea
                rows={2}
                maxLength={2000}
                value={content.expectedAction ?? ""}
                onChange={(e) => change({ ...content, expectedAction: e.target.value })}
              />
            </label>
            <div>
              <h4 className="font-medium">
                <T>Content to publish</T>
              </h4>
              <p className={copy}>{preview}</p>
            </div>
          </>
        ) : (
          <label className={label}>
            <T>Content to publish</T>
            <Textarea
              rows={5}
              maxLength={32768}
              value={content.body}
              onChange={(e) => change({ ...content, body: e.target.value })}
            />
          </label>
        )}
        <label className={label}>
          <T>Applies when</T>
          <Input
            value={content.applicability}
            maxLength={2000}
            onChange={(e) => change({ ...content, applicability: e.target.value })}
          />
        </label>
        <label className={label}>
          <T>Decision this informs</T>
          <Input
            value={content.decisionUse}
            maxLength={2000}
            onChange={(e) => change({ ...content, decisionUse: e.target.value })}
          />
        </label>
        <label className={label}>
          <T>Source visible to project members</T>
          <Textarea
            rows={2}
            maxLength={32768}
            value={content.source}
            onChange={(e) => change({ ...content, source: e.target.value })}
          />
        </label>
        <label className={label}>
          <T>Review when (optional)</T>
          <Input
            value={content.reviewWhen ?? ""}
            maxLength={2000}
            onChange={(e) => change({ ...content, reviewWhen: e.target.value })}
          />
        </label>
        {draft.source.commit && (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={!!content.requiredCommit}
              onCheckedChange={(val) =>
                change({ ...content, requiredCommit: val ? (draft.source.commit ?? null) : null })
              }
            />
            <T>Require this commit for the rule to apply</T>
          </label>
        )}
        <KnowledgeCaptureAssist
          environmentId={environmentId}
          draft={draft}
          dirty={edited || stale || !!targetMoved || selectingTarget}
        />
        {needsConfirmation && (
          <label className="flex items-start gap-2 text-sm">
            <Checkbox checked={confirmed} onCheckedChange={setConfirmed} />
            {acceptance ? (
              <T>I confirm this expected action and the rule shown above.</T>
            ) : (
              <T>I confirm the rule and source can be shared with this project.</T>
            )}
          </label>
        )}
      </fieldset>
    </CaptureSheet>
  );
}
