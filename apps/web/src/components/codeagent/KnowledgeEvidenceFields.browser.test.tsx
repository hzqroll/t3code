import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { HistoricalDocumentCapture } from "./KnowledgeEvidenceFields";

it("captures a bounded exact excerpt of an approved revision", async () => {
  const capture = vi.fn();
  const body = "批准：编号缺失先补齐，再进行签收。补充：编号缺失先补齐。";
  await using screen = await render(<HistoricalDocumentCapture body={body} onCapture={capture} />);
  await screen.getByText("Draft project knowledge from this revision").click();
  const submit = screen.getByRole("button", { name: "Create or find knowledge draft" });
  const input = screen.getByRole("textbox", { name: "Conclusion from this revision" });
  await input.fill("。");
  await expect.element(submit).toBeDisabled();
  await expect
    .element(screen.getByText("Choose a conclusion containing a letter, number, or symbol."))
    .toBeVisible();
  await input.fill("补");
  await expect.element(submit).toBeEnabled();
  await input.fill("编号齐全可签收");
  await expect.element(submit).toBeDisabled();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  const excerpt = "编号缺失先补齐";
  await input.fill(excerpt);
  await submit.click();
  expect(capture).toHaveBeenCalledExactlyOnceWith({
    start: body.indexOf(excerpt),
    end: body.indexOf(excerpt) + excerpt.length,
  });
  const pre = screen.getByText(body, { exact: true }).element();
  const native = document.createRange(),
    start = body.lastIndexOf(excerpt);
  native.setStart(pre.firstChild!, start);
  native.setEnd(pre.firstChild!, start + excerpt.length);
  const selected = document.getSelection()!;
  selected.removeAllRanges();
  selected.addRange(native);
  pre.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  await submit.click();
  expect(capture).toHaveBeenLastCalledWith({ start, end: start + excerpt.length });
});
