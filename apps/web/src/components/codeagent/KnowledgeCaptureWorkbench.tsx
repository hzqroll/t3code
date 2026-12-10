import { useAtomValue } from "@effect/atom-react";
import {
  CommandId,
  type CodeAgentCandidate,
  type CodeAgentCaptureDraft,
  type CodeAgentCaptureSummary,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { useRef, useState, useSyncExternalStore } from "react";
import { useEnvironmentSessionId } from "../../state/session";
import { captureScratchKey, readScratch, subscribeCaptureScratch } from "./knowledgeCaptureScratch";
import { randomUUID } from "~/lib/utils";
import {
  codeAgentCaptureAuthor,
  codeAgentCaptureList,
  codeAgentCaptureGet,
  codeAgentCaptureVersion,
  codeAgentCaptureWrite,
  codeAgentKnowledgeRead,
} from "../../state/codeAgent";
import {
  formatEnvironmentQueryError,
  useEnvironmentQuery,
  useEnvironmentQueryRefresh,
} from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  CaptureSheet,
  CaptureVersionDetails,
  KnowledgeCaptureReview,
} from "./KnowledgeCaptureReview";
import { knowledgeCategoryLabels } from "./GovernanceAssetDraft";

type Context = { environmentId: EnvironmentId; projectId: string };
type Placement =
  | { kind: "inbox" }
  | { kind: "entry"; draftId: string; initiallyOpen: boolean }
  | { kind: "author"; requestId: string; attemptId: string; candidate: CodeAgentCandidate };

const statuses = {
  review: msg("Ready for review"),
  incomplete: msg("Needs details"),
  ignored: msg("Ignored"),
  covered: msg("Covered by existing knowledge"),
  published: msg("Published"),
} satisfies Record<CodeAgentCaptureDraft["status"], string>;
const sources = {
  author: msg("Author suggestion"),
  document: msg("Approved document"),
  acceptance: msg("Acceptance finding"),
  chat: msg("Chat excerpt"),
} satisfies Record<CodeAgentCaptureDraft["source"]["kind"], string>;
const editable = (draft: CodeAgentCaptureSummary) =>
  draft.status === "review" || draft.status === "incomplete";
const originalProjectReceipt = (draft: CodeAgentCaptureSummary) =>
  draft.writeback === "unavailable" || (draft.status === "published" && draft.release === null);

function OriginalProjectReceipt() {
  return (
    <div className="space-y-1">
      <p className="font-medium">
        <T>Published in the original knowledge project</T>
      </p>
      <p className="text-sm text-muted-foreground">
        <T>Switch back to that project to view this receipt.</T>
      </p>
    </div>
  );
}

export function KnowledgeCaptureEntry({
  environmentId,
  projectId,
  draftId,
  initiallyOpen = false,
  onClose,
}: Context & { draftId: string; initiallyOpen?: boolean; onClose?: () => void }) {
  return (
    <CaptureItems
      key={JSON.stringify([environmentId, projectId, draftId, !!onClose])}
      environmentId={environmentId}
      projectId={projectId}
      placement={{ kind: "entry", draftId, initiallyOpen: initiallyOpen || !!onClose }}
      {...(onClose ? { onClose } : {})}
    />
  );
}
export function KnowledgeCaptureInbox(props: Context) {
  return (
    <CaptureItems
      key={JSON.stringify([props.environmentId, props.projectId])}
      {...props}
      placement={{ kind: "inbox" }}
    />
  );
}
export function KnowledgeCaptureAuthorSuggestions({
  environmentId,
  projectId,
  requestId,
  attemptId,
  candidate,
}: Context & { requestId: string; attemptId: string; candidate: CodeAgentCandidate }) {
  if (!candidate.knowledgeSuggestions?.length) return null;
  return (
    <CaptureItems
      key={JSON.stringify([environmentId, projectId, attemptId, candidate.sha])}
      environmentId={environmentId}
      projectId={projectId}
      placement={{ kind: "author", requestId, attemptId, candidate }}
    />
  );
}

function CaptureItems({
  environmentId,
  projectId,
  placement,
  onClose,
}: Context & { placement: Placement; onClose?: () => void }) {
  const m = useMessages(),
    gt = useGT();
  const permitted = useAtomValue(codeAgentCaptureWrite.permissionAtom(environmentId));
  const [cursors, setCursors] = useState<string[]>([]);
  const after = cursors.at(-1);
  const list = useEnvironmentQuery(
    permitted && placement.kind !== "entry"
      ? codeAgentCaptureList({
          environmentId,
          input: {
            projectId,
            limit: 25,
            ...(after ? { after } : {}),
            ...(placement.kind === "author"
              ? {
                  requestId: placement.requestId,
                  attemptId: placement.attemptId,
                  kind: "author" as const,
                }
              : {}),
          },
        })
      : null,
    m,
  );
  const vault = useEnvironmentQueryRefresh(
    permitted ? codeAgentKnowledgeRead({ environmentId, input: { projectId } }) : null,
  );
  const write = useAtomCommand(codeAgentCaptureWrite, { reportFailure: false });
  const capture = useAtomCommand(codeAgentCaptureAuthor, { reportFailure: false });
  const [selected, setSelected] = useState<string | null>(
    placement.kind === "entry" && placement.initiallyOpen ? placement.draftId : null,
  );
  const [changed, setChanged] = useState<CodeAgentCaptureDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [handledOpen, setHandledOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opener] = useState(() =>
    onClose && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const focusRef = useRef<HTMLElement | null>(opener),
    containerRef = useRef<HTMLDivElement | null>(null);
  const id = selected ?? (placement.kind === "entry" ? placement.draftId : null);
  const detail = useEnvironmentQuery(
    permitted && id
      ? codeAgentCaptureGet({ environmentId, input: { projectId, draftId: id } })
      : null,
    m,
  );
  function refresh() {
    if (placement.kind !== "entry") list.refresh();
    if (id) detail.refresh();
  }
  const selectedChange = changed?.id === id ? changed : null;
  const currentDraft =
    !detail.error &&
    !(detail.data && originalProjectReceipt(detail.data)) &&
    selectedChange &&
    (!detail.data ||
      selectedChange.revision > detail.data.revision ||
      (selectedChange.revision === detail.data.revision &&
        selectedChange.writeback === "written" &&
        detail.data.writeback === "pending"))
      ? selectedChange
      : detail.error
        ? null
        : detail.data;
  const all =
    placement.kind === "entry" ? (currentDraft ? [currentDraft] : []) : (list.data?.items ?? []);
  const existing = changed && all.find((d) => d.id === changed.id);
  const visible =
    placement.kind !== "entry" &&
    changed &&
    ((placement.kind === "author" && !existing) ||
      (existing &&
        !originalProjectReceipt(existing) &&
        (changed.revision > existing.revision ||
          (changed.revision === existing.revision &&
            changed.writeback === "written" &&
            existing.writeback === "pending"))))
      ? [...all.filter((d) => d.id !== changed.id), changed]
      : all;
  const active = selected ? currentDraft : null;
  const sourceQuery = placement.kind === "entry" ? detail : list;
  const release = useEnvironmentQuery(
    permitted && active?.release
      ? codeAgentCaptureVersion({
          environmentId,
          input: { projectId, proposalId: active.release.proposalId },
        })
      : null,
    m,
  );
  const remaining =
    placement.kind === "author"
      ? (placement.candidate.knowledgeSuggestions ?? [])
          .map((s, index) => ({ s, index }))
          .filter(({ index }) => !visible.some((d) => d.source.suggestionIndex === index))
      : [];
  const sessionId = useEnvironmentSessionId(environmentId);
  const recovery = useSyncExternalStore(
    subscribeCaptureScratch,
    () =>
      JSON.stringify(
        permitted && sessionId
          ? visible
              .filter((draft) => {
                if (editable(draft) || originalProjectReceipt(draft)) return false;
                const scratch = readScratch(
                  captureScratchKey(environmentId, sessionId, projectId, draft.id),
                );
                return scratch !== null;
              })
              .map((draft) => draft.id)
          : [],
      ),
    () => "[]",
  );
  const recoverable = new Set<string>(JSON.parse(recovery));
  const actionItems = visible.filter((draft) => editable(draft) || recoverable.has(draft.id)),
    handled = visible.filter((draft) => !editable(draft) && !recoverable.has(draft.id));

  const pendingCount = actionItems.length - recoverable.size;
  const onlyLocalEdits = pendingCount === 0 && recoverable.size > 0;

  function receive(draft: CodeAgentCaptureDraft) {
    setChanged(draft);
    if (!editable(draft) && placement.kind === "inbox") setHandledOpen(true);
    if (draft.status === "published") vault.refresh();
  }
  function close() {
    const id = selected;
    setSelected(null);
    onClose?.();
    queueMicrotask(() => {
      const target = id
        ? containerRef.current?.querySelector<HTMLElement>('[data-draft="' + CSS.escape(id) + '"]')
        : null;
      (
        target ??
        (focusRef.current?.isConnected ? focusRef.current : null) ??
        containerRef.current
      )?.focus({ preventScroll: true });
    });
  }
  async function restoreOrWriteback(
    draft: CodeAgentCaptureSummary,
    action: "restore" | "retry-writeback",
  ) {
    if (busy || !permitted) return;
    setBusy(true);
    setError(null);
    const response = await write({
      environmentId,
      input: {
        projectId,
        draftId: draft.id,
        expectedRevision: draft.revision,
        commandId: CommandId.make(randomUUID()),
        action,
      },
    });
    setBusy(false);
    if (response._tag === "Failure") {
      setError(formatEnvironmentQueryError(response.cause, m));
      refresh();
      return;
    }
    receive(response.value);
    if (action === "restore") setSelected(draft.id);
  }
  async function start(index: number) {
    if (placement.kind !== "author" || busy || !permitted) return;
    setBusy(true);
    setError(null);
    const response = await capture({
      environmentId,
      input: {
        projectId,
        requestId: placement.requestId,
        attemptId: placement.attemptId,
        suggestionIndex: index,
      },
    });
    setBusy(false);
    if (response._tag === "Failure") {
      setError(formatEnvironmentQueryError(response.cause, m));
      refresh();
      return;
    }
    receive(response.value);
    setSelected(response.value.id);
  }
  function row(draft: CodeAgentCaptureSummary) {
    const hasLocalEdits = recoverable.has(draft.id);
    if (originalProjectReceipt(draft))
      return (
        <li
          key={draft.id}
          data-draft={draft.id}
          tabIndex={-1}
          className="min-w-0 border-s-2 ps-3 text-sm"
        >
          <OriginalProjectReceipt />
        </li>
      );
    return (
      <li
        key={draft.id}
        className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-s-2 ps-3 text-sm"
      >
        <div className="min-w-0 flex-1 basis-44 space-y-1">
          <p className="font-medium break-words">{draft.content.title || draft.source.summary}</p>
          <p className="text-xs text-muted-foreground">
            {m(sources[draft.source.kind])} · {m(knowledgeCategoryLabels[draft.content.category])} ·{" "}
            {m(statuses[draft.status])}
            {draft.release && <> · v{draft.release.version}</>}
            {hasLocalEdits && (
              <>
                {" "}
                · <T>Unsaved changes</T>
              </>
            )}
            {draft.writeback === "pending" && (
              <>
                {" "}
                · <T>Waiting for file writeback</T>
              </>
            )}
            {draft.writeback === "written" && (
              <>
                {" "}
                · <T>Written to library</T>
              </>
            )}
            {draft.writeback === "superseded" && (
              <>
                {" "}
                · <T>Newer version on disk</T>
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-draft={draft.id}
            disabled={
              busy ||
              (!hasLocalEdits && !editable(draft) && draft.status !== "ignored" && !draft.release)
            }
            onClick={(e) => {
              focusRef.current = e.currentTarget;
              if (hasLocalEdits) {
                if (placement.kind === "inbox") setHandledOpen(true);
                setSelected(draft.id);
              } else if (draft.status === "ignored") void restoreOrWriteback(draft, "restore");
              else setSelected(draft.id);
            }}
          >
            {hasLocalEdits ? (
              <T>Review changes</T>
            ) : draft.status === "ignored" ? (
              <T>Restore suggestion</T>
            ) : draft.release ? (
              <T>View approved version</T>
            ) : !editable(draft) ? (
              <T>This version is unavailable.</T>
            ) : draft.status === "incomplete" ? (
              <T>Complete draft</T>
            ) : (
              <T>Review draft</T>
            )}
          </Button>
          {draft.writeback === "pending" && draft.release && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void restoreOrWriteback(draft, "retry-writeback")}
            >
              <T>Retry file writeback</T>
            </Button>
          )}
        </div>
      </li>
    );
  }
  if (!permitted)
    return onClose ? (
      <CaptureSheet title={gt`Review knowledge draft`} close={close} focusRef={focusRef}>
        <p>
          <T>This draft is unavailable.</T>
        </p>
      </CaptureSheet>
    ) : null;
  return (
    <div ref={containerRef} tabIndex={-1} className="min-w-0 space-y-2 text-sm">
      {!onClose && (
        <>
          {placement.kind !== "entry" && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h5 className="font-medium">
                {placement.kind === "inbox" ? (
                  onlyLocalEdits ? (
                    <T>Unsaved changes</T>
                  ) : (
                    <T>Knowledge suggestions to review</T>
                  )
                ) : (
                  <T>Author knowledge suggestions</T>
                )}
                {placement.kind === "author" && (
                  <> · {placement.candidate.knowledgeSuggestions?.length}</>
                )}
                {placement.kind === "inbox" &&
                  !after &&
                  !list.data?.nextCursor &&
                  list.isSuccess && <> · {onlyLocalEdits ? recoverable.size : pendingCount}</>}
              </h5>
              {placement.kind === "inbox" && (
                <Button type="button" size="sm" variant="ghost" onClick={refresh}>
                  <T>Refresh</T>
                </Button>
              )}
            </div>
          )}
          {(error ?? sourceQuery.error) && (
            <div role="alert" className="flex flex-wrap items-center gap-2">
              <span>{error ?? sourceQuery.error}</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setError(null);
                  refresh();
                }}
              >
                <T>Retry</T>
              </Button>
            </div>
          )}
          {sourceQuery.isSuccess && (
            <>
              <ul className="space-y-2">
                {(placement.kind === "inbox" ? actionItems : visible).map(row)}
              </ul>
              {placement.kind === "inbox" && !actionItems.length && (
                <p className="text-muted-foreground">
                  {after || list.data?.nextCursor ? (
                    <T>No pending suggestions on this page.</T>
                  ) : (
                    <T>No knowledge suggestions to review.</T>
                  )}
                </p>
              )}
              {placement.kind === "inbox" && handled.length > 0 && (
                <details open={handledOpen} onToggle={(e) => setHandledOpen(e.currentTarget.open)}>
                  <summary className="cursor-pointer">
                    <T>Handled suggestions</T> · {handled.length}
                  </summary>
                  <ul className="mt-2 space-y-2">{handled.map(row)}</ul>
                </details>
              )}
              {remaining.length > 0 && (
                <ul className="space-y-2">
                  {remaining.map(({ s, index }) => (
                    <li key={index} className="flex flex-wrap items-center gap-2">
                      <p className="min-w-0 flex-1 basis-48 break-words">
                        {s.body.split("\n", 1)[0]?.slice(0, 160)}
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={(e) => {
                          focusRef.current = e.currentTarget;
                          void start(index);
                        }}
                      >
                        <T>Draft from suggestion</T>
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              {placement.kind === "entry" && !visible.length && (
                <Button type="button" size="sm" variant="outline" onClick={refresh}>
                  <T>Reload source draft</T>
                </Button>
              )}
            </>
          )}
          {!sourceQuery.data && !sourceQuery.isSuccess && !sourceQuery.error && (
            <p role="status">
              <T>Loading…</T>
            </p>
          )}
          {placement.kind === "inbox" && (after || list.data?.nextCursor) && (
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={!after || list.isPending}
                onClick={() => {
                  setChanged(null);
                  setCursors(cursors.slice(0, -1));
                }}
              >
                <T>Previous page</T>
              </Button>
              <span className="text-muted-foreground">{gt`Page ${{ page: cursors.length + 1 }}`}</span>
              <Button
                variant="outline"
                size="sm"
                disabled={!list.data?.nextCursor || list.isPending}
                onClick={() => {
                  const cursor = list.data?.nextCursor;
                  if (cursor) {
                    setChanged(null);
                    setCursors([...cursors, cursor]);
                  }
                }}
              >
                <T>Next page</T>
              </Button>
            </div>
          )}
        </>
      )}
      {selected && !active && (
        <CaptureSheet title={gt`Review knowledge draft`} close={close} focusRef={focusRef}>
          {detail.error ? (
            <div role="alert">
              {detail.error}
              <Button variant="ghost" size="sm" onClick={detail.refresh}>
                <T>Retry</T>
              </Button>
            </div>
          ) : detail.isSuccess ? (
            <p>
              <T>This draft is unavailable.</T>
            </p>
          ) : (
            <p role="status">
              <T>Loading…</T>
            </p>
          )}
        </CaptureSheet>
      )}
      {active && (
        <KnowledgeCaptureReview
          key={active.id}
          environmentId={environmentId}
          draft={active}
          close={close}
          changed={receive}
          refresh={refresh}
          focusRef={focusRef}
        >
          {active.release ? (
            <CaptureSheet
              title={gt`Approved version v${{ version: active.release.version }}`}
              close={close}
              focusRef={focusRef}
            >
              {release.error ? (
                <div role="alert">
                  {release.error}
                  <Button type="button" size="sm" variant="ghost" onClick={release.refresh}>
                    <T>Retry</T>
                  </Button>
                </div>
              ) : release.data ? (
                <CaptureVersionDetails value={release.data} />
              ) : release.isSuccess ? (
                <p>
                  <T>This version is unavailable.</T>
                </p>
              ) : (
                <p role="status">
                  <T>Loading…</T>
                </p>
              )}
            </CaptureSheet>
          ) : (
            !editable(active) && (
              <CaptureSheet title={gt`Review knowledge draft`} close={close} focusRef={focusRef}>
                {originalProjectReceipt(active) ? (
                  <OriginalProjectReceipt />
                ) : active.status === "ignored" ? (
                  <>
                    <p>{m(statuses.ignored)}</p>
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy}
                      onClick={() => void restoreOrWriteback(active, "restore")}
                    >
                      <T>Restore suggestion</T>
                    </Button>
                    {error && <p role="alert">{error}</p>}
                  </>
                ) : (
                  <p>
                    <T>This version is unavailable.</T>
                  </p>
                )}
              </CaptureSheet>
            )
          )}
        </KnowledgeCaptureReview>
      )}
    </div>
  );
}
