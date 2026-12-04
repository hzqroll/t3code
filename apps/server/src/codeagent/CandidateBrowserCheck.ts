import {
  CodeAgentRunningVersion,
  type CodeAgentBrowserCriterion,
  type CodeAgentValidationReceipt,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import { ServerBrowserContexts } from "../preview/ServerBrowserContexts.ts";
import {
  COMMIT_HEADER,
  StaticCandidateSite,
  TREE_HEADER,
  VERSION_PATH,
} from "./StaticCandidateSite.ts";
import { StageError } from "./StageDispatch.ts";

type Check = Pick<
  CodeAgentValidationReceipt,
  "reason" | "observedStart" | "observedEnd" | "before" | "after" | "samePage"
> & {
  readonly png: Uint8Array | null;
};
export const emptyCheck = {
  observedStart: null,
  observedEnd: null,
  before: null,
  after: null,
  samePage: null,
  png: null,
} as const;
const versionJson = Schema.decodeUnknownEffect(CodeAgentRunningVersion);
const optionalHeaderVersion = Schema.decodeUnknownOption(CodeAgentRunningVersion);
const matches = (expected: CodeAgentRunningVersion, actual: CodeAgentRunningVersion | null) =>
  actual?.sha === expected.sha && actual.tree === expected.tree;

const make = Effect.gen(function* () {
  const site = yield* StaticCandidateSite;
  const http = yield* HttpClient.HttpClient;
  const chrome = yield* PreviewBrowser.PreviewBrowser;
  const platform = yield* HostProcess.Platform;
  const version = (origin: string) =>
    http.get(origin + VERSION_PATH).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(versionJson),
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => null),
    );
  const browserCheck = Effect.fn("CodeAgentCandidateBrowser.check")(function* (
    origin: string,
    expected: CodeAgentRunningVersion,
    criterion: CodeAgentBrowserCriterion,
  ) {
    const executable = yield* chrome.executable;
    const contexts = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new ServerBrowserContexts({
            executable: async () => executable,
            profilesDir: "",
            chrome: { version: PreviewBrowser.VERSION, platform },
          }),
      ),
      (browser) => Effect.promise(() => browser.close()),
    );
    return yield* Effect.tryPromise({
      try: async () => {
        const page = await contexts.scratchPage();
        page.setDefaultTimeout(10_000);
        await page
          .context()
          .route(["**", "*"].join("/"), (route) =>
            new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
          );
        await page.setViewportSize({ width: criterion.width, height: criterion.height });
        const address = origin + criterion.entry;
        const loaded = await page.goto(address, { waitUntil: "load", timeout: 15_000 });
        const versionHeader = Option.getOrNull(
          optionalHeaderVersion({
            sha: loaded?.headers()[COMMIT_HEADER],
            tree: loaded?.headers()[TREE_HEADER],
          }),
        );
        if (!matches(expected, versionHeader))
          return { ...emptyCheck, reason: "wrong-runtime-version" as const };
        if (!loaded?.ok() || page.url() !== address)
          return { ...emptyCheck, reason: "browser-assertion-failed" as const };
        const button = page.locator(criterion.selector);
        const observe = async () => ({
          text: (await button.innerText()).trim(),
          disabled: await button.isDisabled(),
        });
        const before = await observe();
        if (before.text !== criterion.before || before.disabled)
          return { ...emptyCheck, before, reason: "browser-assertion-failed" as const };
        await button.click();
        const samePage = page.url() === address;
        const after = samePage ? await observe() : null;
        const passed = after?.text === criterion.after && after.disabled === criterion.disableAfter;
        const png = passed
          ? await page.screenshot({
              type: "png",
              scale: "css",
              animations: "disabled",
              timeout: 10_000,
            })
          : null;
        return {
          ...emptyCheck,
          before,
          after,
          samePage,
          png,
          reason: passed ? null : ("browser-assertion-failed" as const),
        };
      },
      catch: () => new StageError({ message: "The browser check could not be completed." }),
    });
  }, Effect.scoped);

  const run = Effect.fn("CodeAgentCandidateBrowser.run")(function* (
    attemptId: string,
    expected: CodeAgentRunningVersion,
    criterion: CodeAgentBrowserCriterion,
  ): Effect.fn.Return<Check, StageError, Scope.Scope> {
    const origin = yield* site.start(attemptId, expected.sha);
    const observedStart = yield* version(origin);
    if (!matches(expected, observedStart))
      return {
        ...emptyCheck,
        observedStart,
        reason: observedStart ? "wrong-runtime-version" : "runtime-unavailable",
      };
    const checked = yield* browserCheck(origin, expected, criterion).pipe(
      Effect.orElseSucceed(() => ({ ...emptyCheck, reason: "browser-assertion-failed" as const })),
    );
    const observedEnd = yield* version(origin);
    return matches(expected, observedEnd)
      ? { ...checked, observedStart, observedEnd }
      : {
          ...checked,
          png: null,
          observedStart,
          observedEnd,
          reason: observedEnd ? "wrong-runtime-version" : "runtime-unavailable",
        };
  }, Effect.scoped);
  return { run };
});

export class CandidateBrowserCheck extends Context.Service<
  CandidateBrowserCheck,
  Effect.Success<typeof make>
>()("t3/codeagent/CandidateBrowserCheck") {}
export const layer = Layer.effect(CandidateBrowserCheck, make);
