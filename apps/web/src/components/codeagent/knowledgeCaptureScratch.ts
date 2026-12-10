import { CodeAgentCaptureContent, type EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const changeEvent = "t3:knowledge-review-changed";

export function captureScratchKey(
  environmentId: EnvironmentId,
  sessionId: string | null,
  projectId: string,
  draftId: string,
) {
  return sessionId
    ? "t3:knowledge-review:" + JSON.stringify([environmentId, sessionId, projectId, draftId])
    : null;
}

export function subscribeCaptureScratch(notify: () => void) {
  window.addEventListener(changeEvent, notify);
  return () => window.removeEventListener(changeEvent, notify);
}

const scratchSchema = Schema.Struct({
  revision: Schema.Int,
  content: CodeAgentCaptureContent,
  original: CodeAgentCaptureContent,
});
const validScratch = Schema.is(scratchSchema);

export function readScratch(key: string | null) {
  if (!key) return null;
  try {
    const value: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
    return validScratch(value) && changedCaptureFields(value.content, value.original).length > 0
      ? value
      : null;
  } catch {
    return null;
  }
}

export function changedCaptureFields(
  content: CodeAgentCaptureContent,
  original: CodeAgentCaptureContent,
) {
  const keys = Object.keys({ ...original, ...content }) as Array<keyof CodeAgentCaptureContent>;
  return keys.filter((key) => (content[key] ?? "") !== (original[key] ?? ""));
}

export function storeScratch(
  key: string | null,
  content: CodeAgentCaptureContent | null,
  revision: number,
  original: CodeAgentCaptureContent,
) {
  if (!key) return;
  try {
    const hadEdits = window.sessionStorage.getItem(key) !== null;
    const hasEdits = content !== null && changedCaptureFields(content, original).length > 0;
    if (hasEdits)
      window.sessionStorage.setItem(key, JSON.stringify({ revision, content, original }));
    else window.sessionStorage.removeItem(key);
    if (hasEdits !== hadEdits) window.dispatchEvent(new Event(changeEvent));
  } catch {
    // Keeping the form open still allows the owner to save directly on the host.
  }
}
