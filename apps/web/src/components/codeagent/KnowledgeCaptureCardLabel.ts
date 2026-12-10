import type { CodeAgentKnowledgeState } from "@t3tools/contracts";

type PublishedCard = CodeAgentKnowledgeState["available"][number];

export function knowledgeCardTitle(body: string, key: string, title?: string) {
  if (title?.trim()) return title.trim();
  const firstLine = body.trimStart().split(/\r?\n/, 1)[0]?.trim() ?? "";
  const heading = /^#{1,6}(?:[ \t]+(.*))?$/.exec(firstLine);
  return (heading ? heading[1]?.replace(/[ \t]+#+$/, "").trim() : firstLine) || key;
}

export function captureCardLabels(cards: ReadonlyArray<PublishedCard>) {
  const groups = new Map<string, string[]>();
  for (const card of cards) {
    const label = `${knowledgeCardTitle(card.content.body, card.key, card.title)} · v${card.version}`;
    const keys = groups.get(label);
    if (keys) keys.push(card.key);
    else groups.set(label, [card.key]);
  }
  const labels = new Map<string, string>();
  for (const [label, keys] of groups) {
    const shortKeys = keys.map((key) => key.slice(-8));
    const distinct = new Set(shortKeys).size === keys.length;
    keys.forEach((key, index) => {
      const suffix = distinct ? shortKeys[index] : `#${index + 1}`;
      labels.set(key, keys.length === 1 ? label : `${label} · ${suffix}`);
    });
  }
  return labels;
}
