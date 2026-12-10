import {
  hasKnowledgeExcerptContent,
  type CodeAgentAcceptanceCommand,
  type CodeAgentAcceptanceRound,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

type Selection = { text: string; start: number };
export function selectDocumentExcerpt(body: string, text: string, offset?: number) {
  const value = text.trim();
  const start = value
    ? offset !== undefined && offset >= 0 && body.startsWith(value, offset)
      ? offset
      : body.indexOf(value)
    : -1;
  return start >= 0 && value.length <= 2000 && hasKnowledgeExcerptContent(value)
    ? { start, end: start + value.length }
    : null;
}

export function SelectableEvidenceText({
  body,
  onPick,
}: {
  body: string;
  onPick: (selection: Selection) => void;
}) {
  function pick(node: HTMLPreElement) {
    const selection = node.ownerDocument.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!node.contains(range.commonAncestorContainer)) return;
    const prefix = range.cloneRange();
    prefix.selectNodeContents(node);
    prefix.setEnd(range.startContainer, range.startOffset);
    const raw = range.toString(),
      text = raw.trim();
    if (text && text.length <= 2000)
      onPick({ text, start: prefix.toString().length + raw.indexOf(text) });
  }
  return (
    <pre
      className="whitespace-pre-wrap break-words"
      onPointerUp={(e) => pick(e.currentTarget)}
      onKeyUp={(e) => pick(e.currentTarget)}
    >
      {body}
    </pre>
  );
}

export function DocumentExcerptField({
  body,
  text,
  onChange,
}: {
  body: string;
  text: string;
  onChange: (s: string) => void;
}) {
  return (
    <div className="grid gap-1">
      <label className="grid gap-1 text-sm">
        <T>Conclusion from this revision</T>
        <Textarea maxLength={2000} value={text} onChange={(e) => onChange(e.target.value)} />
      </label>
      {text.trim() && !selectDocumentExcerpt(body, text) && (
        <p role="alert">
          {hasKnowledgeExcerptContent(text) ? (
            <T>Use an exact excerpt of the document.</T>
          ) : (
            <T>Choose a conclusion containing a letter, number, or symbol.</T>
          )}
        </p>
      )}
    </div>
  );
}

export function HistoricalDocumentCapture({
  body,
  onCapture,
}: {
  body: string;
  onCapture: (range: { start: number; end: number }) => void;
}) {
  const [excerpt, setExcerpt] = useState<Selection>({ text: "", start: -1 });
  const range = selectDocumentExcerpt(body, excerpt.text, excerpt.start);
  return (
    <>
      <SelectableEvidenceText body={body} onPick={setExcerpt} />
      <details>
        <summary className="cursor-pointer">
          <T>Draft project knowledge from this revision</T>
        </summary>
        <div className="mt-2 grid gap-2">
          <DocumentExcerptField
            body={body}
            text={excerpt.text}
            onChange={(text) => setExcerpt({ text, start: -1 })}
          />
          <Button
            size="sm"
            type="button"
            variant="outline"
            disabled={!range}
            onClick={() => range && onCapture(range)}
          >
            <T>Create or find knowledge draft</T>
          </Button>
        </div>
      </details>
    </>
  );
}

type Finding = Extract<CodeAgentAcceptanceCommand, { action: "capture-receipt" }>["finding"];
export function ReceiptFindingFields({ rounds }: { rounds?: readonly CodeAgentAcceptanceRound[] }) {
  const gt = useGT();
  return (
    <div className="grid gap-2">
      {rounds && (
        <label className="grid gap-1 text-sm">
          <T>Evidence receipt</T>
          <select
            name="findingReceipt"
            className="w-full rounded-md border bg-background px-2 py-1"
            required
            defaultValue=""
          >
            <option value="" disabled>{gt`Select an executed receipt`}</option>
            {rounds.flatMap((r) =>
              r.receiptIds.map((id) => (
                <option key={id} value={id}>
                  {gt`Round ${r.number}`} · {id}
                </option>
              )),
            )}
          </select>
        </label>
      )}
      <label className="grid gap-1 text-sm">
        <T>Input or situation in this finding</T>
        <Textarea name="findingCondition" required maxLength={2000} />
      </label>
      <label className="grid gap-1 text-sm">
        <T>Expected business action (optional)</T>
        <Textarea name="findingExpected" maxLength={2000} />
      </label>
    </div>
  );
}
export function receiptFinding(data: FormData, roundId: string, receiptId: string): Finding {
  const expectedAction = String(data.get("findingExpected") ?? "").trim();
  return {
    roundId,
    receiptId,
    condition: String(data.get("findingCondition") ?? "").trim(),
    ...(expectedAction ? { expectedAction } : {}),
  };
}
