import { useAtomValue } from "@effect/atom-react";
import {
  MessageId,
  type CodeAgentChatSelection,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { BookPlusIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useEnvironment } from "../../state/environments";
import { codeAgentChatShare, codeAgentChatSource } from "../../state/codeAgent";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogTrigger,
} from "../ui/dialog";
import { Select, SelectPopup, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { KnowledgeCaptureEntry } from "./KnowledgeCaptureWorkbench";

type Source = {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: string;
  start?: number;
  end?: number;
  selectedDigest?: string;
};

function ShareForm({
  refInfo,
  source,
  openDraft,
  move,
}: {
  refInfo: Source;
  source: CodeAgentChatSelection;
  openDraft: (projectId: string, id: string) => void;
  move: (n: number) => void;
}) {
  const gt = useGT(),
    m = useMessages();
  const [project, setProject] = useState(source.suggestedProjectId ?? "");
  const [excerpt, setExcerpt] = useState(
    refInfo.end !== undefined && refInfo.start === source.start
      ? source.text.slice(0, refInfo.end - source.start)
      : source.text,
  );
  const [note, setNote] = useState("");
  const [selectedOffset, setSelectedOffset] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const share = useAtomCommand(codeAgentChatShare, { reportFailure: false });
  const permitted = useAtomValue(codeAgentChatShare.permissionAtom(refInfo.environmentId));
  const trimmed = excerpt.trim();
  const match = source.text.indexOf(trimmed);
  const ambiguous = match >= 0 && source.text.indexOf(trimmed, match + 1) >= 0;
  const offset =
    selectedOffset !== null &&
    source.text.slice(selectedOffset, selectedOffset + trimmed.length) === trimmed
      ? selectedOffset
      : ambiguous
        ? -1
        : match;
  const original = source.captures.find(
    (item) =>
      item.projectId === project &&
      item.start === source.start + offset &&
      item.end === source.start + offset + trimmed.length,
  );
  const save = async () => {
    if (!project || offset < 0 || !trimmed) return;
    if (original) {
      openDraft(project, original.draftId);
      return;
    }
    if (!note.trim() || busy || !permitted) return;
    setBusy(true);
    setError("");
    const result = await share({
      environmentId: refInfo.environmentId,
      input: {
        threadId: refInfo.threadId,
        messageId: MessageId.make(refInfo.messageId),
        sourceHash: source.sourceHash,
        projectId: project,
        start: source.start + offset,
        excerpt: trimmed,
        publicSource: note.trim(),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    openDraft(project, result.value.id);
  };
  return (
    <div className="grid gap-3">
      <label className="grid gap-1">
        <T>Excerpt to share</T>
        <Textarea
          value={excerpt}
          onChange={(e) => {
            setSelectedOffset(null);
            setExcerpt(e.currentTarget.value);
          }}
        />
      </label>
      {ambiguous && (
        <label className="grid gap-1">
          <T>Select the occurrence in the message</T>
          <Select value={selectedOffset} onValueChange={setSelectedOffset}>
            <SelectTrigger aria-label={gt`Choose an occurrence`}>
              <SelectValue placeholder={gt`Choose an occurrence`} />
            </SelectTrigger>
            <SelectPopup>
              {Array.from({ length: source.text.length }, (_, n) => n)
                .filter((n) => trimmed && source.text.startsWith(trimmed, n))
                .map((n) => (
                  <SelectItem value={n} key={n}>
                    {source.start + n + 1}
                  </SelectItem>
                ))}
            </SelectPopup>
          </Select>
        </label>
      )}
      {source.length > 4000 && (
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={source.start === 0}
            onClick={() => move(Math.max(0, source.start - 4000))}
          >
            <T>Previous excerpt</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={source.start + source.text.length >= source.length}
            onClick={() => move(source.start + source.text.length)}
          >
            <T>Next excerpt</T>
          </Button>
        </div>
      )}
      <label className="grid gap-1">
        <T>Business project</T>
        <Select value={project || null} onValueChange={(v) => setProject(v ?? "")}>
          <SelectTrigger aria-label={gt`Choose a project`}>
            <SelectValue placeholder={gt`Choose a project`}>
              {source.projects.find((p) => p.id === project)?.name}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {source.projects.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </label>
      {!original && (
        <label className="grid gap-1">
          <T>Source visible to project members</T>
          <Input value={note} maxLength={2000} onChange={(e) => setNote(e.currentTarget.value)} />
        </label>
      )}
      <p className="text-xs text-muted-foreground">
        <T>
          Project reviewers will see the selected excerpt and the source description. The original
          thread title stays private.
        </T>
      </p>
      {trimmed && match < 0 && (
        <p role="status">
          <T>Select exact words from the original message.</T>
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <Button
        disabled={
          busy || !permitted || !trimmed || !project || offset < 0 || (!original && !note.trim())
        }
        onClick={() => void save()}
      >
        {original ? <T>Open existing draft</T> : <T>Share excerpt and review draft</T>}
      </Button>
      {source.captures.length > 0 && (
        <div className="space-y-2">
          <p>
            <T>Previously captured from this message</T>
          </p>
          {source.captures.map((d) => (
            <KnowledgeCaptureEntry
              key={d.draftId}
              environmentId={refInfo.environmentId}
              projectId={d.projectId}
              draftId={d.draftId}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ChatSourceForm({
  refInfo,
  openDraft,
}: {
  refInfo: Source;
  openDraft: (p: string, id: string) => void;
}) {
  const [windowStart, setWindowStart] = useState(refInfo.start ?? 0);
  const m = useMessages();
  const query = useEnvironmentQuery(
    codeAgentChatSource({
      environmentId: refInfo.environmentId,
      input: {
        threadId: refInfo.threadId,
        messageId: MessageId.make(refInfo.messageId),
        start: windowStart,
      },
    }),
    m,
  );
  if (query.error) return <p role="alert">{query.error}</p>;
  if (!query.data)
    return (
      <p role="status">
        <T>Loading message…</T>
      </p>
    );
  if (refInfo.selectedDigest && query.data.sourceHash !== refInfo.selectedDigest)
    return (
      <p role="alert">
        <T>The message changed. Open the current message to select its excerpt again.</T>
      </p>
    );
  return (
    <ShareForm
      key={query.data.sourceHash + ":" + query.data.start}
      refInfo={refInfo}
      source={query.data}
      openDraft={openDraft}
      move={setWindowStart}
    />
  );
}

export function ChatKnowledgeCapture(props: Source) {
  const gt = useGT();
  const env = useEnvironment(props.environmentId);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{ projectId: string; id: string } | null>(null);
  const allowed = useAtomValue(codeAgentChatShare.permissionAtom(props.environmentId));
  if (!allowed || !env?.serverConfig?.environment.capabilities.codeAgentCapture) return null;
  return (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger
          render={
            <Button
              type="button"
              size={props.end === undefined ? "icon-xs" : "sm"}
              variant="ghost"
              title={gt`Capture as project knowledge`}
              aria-label={
                props.end === undefined
                  ? gt`Capture as project knowledge`
                  : gt`Review selected excerpt`
              }
            />
          }
        >
          <BookPlusIcon />
          {props.end !== undefined && <T>Review selected excerpt</T>}
        </DialogTrigger>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Capture as project knowledge</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            {open && (
              <ChatSourceForm
                refInfo={props}
                openDraft={(projectId, id) => {
                  setOpen(false);
                  setDraft({ projectId, id });
                }}
              />
            )}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
      {draft && (
        <KnowledgeCaptureEntry
          key={draft.id}
          environmentId={props.environmentId}
          projectId={draft.projectId}
          draftId={draft.id}
          initiallyOpen
          onClose={() => setDraft(null)}
        />
      )}
    </>
  );
}
