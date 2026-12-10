import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope } from "@t3tools/contracts";
import type {
  CodeAgentChatReceipt,
  EnvironmentId,
  MessageId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { use, useState } from "react";
import {
  codeAgentCaptureVersion,
  codeAgentChatReceipts,
  codeAgentChatShare,
} from "../../state/codeAgent";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentQuery } from "../../state/query";
import type { MessagesTimelineRow } from "../chat/MessagesTimeline.logic";
import { TimelineRowCtx } from "../chat/timelineRowContext";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogPanel } from "../ui/dialog";
import { knowledgeCategoryLabels } from "./GovernanceAssetDraft";
import { CaptureVersionDetails } from "./KnowledgeCaptureReview";
import { KnowledgeCaptureEntry } from "./KnowledgeCaptureWorkbench";

export function messageReceiptBatches(rows: readonly MessagesTimelineRow[]) {
  const map = new Map<MessageId, MessageId[]>();
  let batch: MessageId[] = [];
  for (const row of rows) {
    if (
      row.kind !== "message" ||
      row.message.streaming ||
      row.message.role === "system" ||
      map.has(row.message.id)
    )
      continue;
    if (batch.length === 80) batch = [];
    batch.push(row.message.id);
    map.set(row.message.id, batch);
  }
  return map;
}

export function ChatKnowledgeReceipts({ messageId }: { messageId: MessageId }) {
  const ctx = use(TimelineRowCtx);
  const batch = ctx.knowledgeReceiptBatches?.get(messageId);
  return ctx.threadRef && batch ? (
    <ReceiptList
      key={JSON.stringify([ctx.threadRef.environmentId, ctx.threadRef.threadId, messageId])}
      thread={ctx.threadRef}
      batch={batch}
      messageId={messageId}
    />
  ) : null;
}

function ReceiptList({
  thread,
  batch,
  messageId,
}: {
  thread: ScopedThreadRef;
  batch: readonly MessageId[];
  messageId: MessageId;
}) {
  const gt = useGT(),
    m = useMessages();
  const read = useEnvironmentQuery(
    codeAgentChatReceipts({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, messageIds: batch },
    }),
    m,
  );
  const edit = useAtomValue(codeAgentChatShare.permissionAtom(thread.environmentId));
  const canReadPublished = useEnvironmentScope(thread.environmentId, AuthFilesystemReadScope);
  const [opened, setOpened] = useState<string | null>(null);
  const rows = read.isSuccess
    ? read.data?.filter(
        (r) => r.messageId === messageId && (r.kind === "published" ? canReadPublished : edit),
      )
    : null;
  if (!rows?.length) return null;
  return (
    <div className="flex max-w-full flex-wrap gap-1">
      {rows.map((receipt) => {
        const { projectId, projectName } = receipt;
        const category = m(knowledgeCategoryLabels[receipt.category]);
        const id = receipt.kind === "draft" ? receipt.draftId : receipt.proposalId;
        let text;
        if (receipt.kind === "published") {
          const version = receipt.version;
          text = gt`Published to ${projectName} · ${category} · v${version}`;
        } else if (receipt.state === "covered")
          text = gt`Already covered in ${projectName} · ${category}`;
        else if (receipt.state === "ignored") text = gt`Ignored in ${projectName} · ${category}`;
        else text = gt`Draft for ${projectName} · ${category}`;
        return (
          <div key={id} className="min-w-0">
            <Button variant="outline" size="xs" onClick={() => setOpened(id)}>
              <span className="truncate">{text}</span>
            </Button>
            {opened === id &&
              (receipt.kind === "draft" ? (
                <KnowledgeCaptureEntry
                  environmentId={thread.environmentId}
                  projectId={projectId}
                  draftId={receipt.draftId}
                  initiallyOpen
                  onClose={() => setOpened(null)}
                />
              ) : (
                <VersionDialog
                  environmentId={thread.environmentId}
                  receipt={receipt}
                  title={text}
                  close={() => setOpened(null)}
                />
              ))}
          </div>
        );
      })}
    </div>
  );
}

function VersionDialog({
  environmentId,
  receipt,
  title,
  close,
}: {
  environmentId: EnvironmentId;
  receipt: Extract<CodeAgentChatReceipt, { kind: "published" }>;
  title: string;
  close: () => void;
}) {
  const m = useMessages();
  const result = useEnvironmentQuery(
    codeAgentCaptureVersion({
      environmentId,
      input: { projectId: receipt.projectId, proposalId: receipt.proposalId },
    }),
    m,
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {result.error ? (
            <p role="alert">
              {result.error}{" "}
              <Button variant="ghost" size="xs" onClick={result.refresh}>
                <T>Retry</T>
              </Button>
            </p>
          ) : result.data ? (
            <CaptureVersionDetails value={result.data} />
          ) : result.isSuccess ? (
            <T>This version is unavailable.</T>
          ) : (
            <T>Loading…</T>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
