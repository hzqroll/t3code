import {
  type ChangeRequest,
  type CodeAgentCandidate,
  type CodeAgentPullObservation,
  CodeAgentRequestError,
  SourceControlProviderKind,
  SourceControlProviderError,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import { verifyCandidate } from "./DependencyScope.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { PullRequestProviderRegistry } from "../pullRequest/PullRequestProviderRegistry.ts";
import { SourceControlProviderRegistry } from "../sourceControl/SourceControlProviderRegistry.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";
import { DevelopmentGit } from "./DevelopmentGit.ts";

const isRequestError = Schema.is(CodeAgentRequestError);
const isProviderError = Schema.is(SourceControlProviderError);

export interface DeliveryIntent {
  readonly requestId: string;
  readonly approval: string;
  readonly reportHash: string;
  readonly receiptIds: ReadonlyArray<string>;
  readonly repository: string;
  readonly candidate: CodeAgentCandidate;
}

export const blocked = (message: string) =>
  new CodeAgentRequestError({ reason: "stage-unavailable", message });
type ForgeResult<A> = Effect.Effect<A, CodeAgentRequestError>;

export class DeliveryForge extends Context.Service<
  DeliveryForge,
  {
    readonly ensurePull: (intent: DeliveryIntent) => ForgeResult<number>;
    readonly observePull: (
      intent: DeliveryIntent,
      number: number,
    ) => ForgeResult<CodeAgentPullObservation>;
  }
>()("t3/codeagent/DeliveryForge") {}

export function matchingBranches(intent: DeliveryIntent, pull: ChangeRequest) {
  return (
    pull.state === "open" &&
    pull.provider === "github" &&
    pull.headRefName === intent.candidate.branch &&
    pull.baseRefName ===
      (intent.candidate.dependency?.targetBranch ?? intent.candidate.baseBranch) &&
    !pull.isCrossRepository &&
    "github.com/" + pull.headRepositoryNameWithOwner?.toLowerCase() === intent.repository &&
    pull.url.toLowerCase() === `https://${intent.repository}/pull/${pull.number}`
  );
}

const receiptLines = (intent: DeliveryIntent) => [
  "codeAgent request: " + intent.requestId,
  "Final approval: " + intent.approval,
  "Approved report: " + intent.reportHash,
  "Candidate: " + intent.candidate.sha,
  "Evidence receipts: " + intent.receiptIds.join(", "),
];

// Change only the receipt owned by this request. Preserve prose and comments added by people.
export function reconcileDescription(body: string, intent: DeliveryIntent): string | null {
  const newline = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(newline);
  const expected = receiptLines(intent);
  const index = lines.indexOf(expected[0]!);
  if (
    index < 0 ||
    lines.lastIndexOf(expected[0]!) !== index ||
    !lines[index + 1]?.startsWith("Final approval: ") ||
    !/^Approved report: [0-9a-f]{64}$/.test(lines[index + 2] ?? "") ||
    !/^Candidate: (?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(lines[index + 3] ?? "") ||
    !lines[index + 4]?.startsWith("Evidence receipts: ")
  )
    return null;
  lines.splice(index, expected.length, ...expected);
  return lines.join(newline);
}

const make = Effect.gen(function* () {
  const providers = yield* SourceControlProviderRegistry;
  const pulls = yield* PullRequestProviderRegistry;
  const vcs = yield* VcsProcess;
  const development = yield* DevelopmentGit;
  const digest = yield* Digest.Digest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const kind = SourceControlProviderKind.make("github");
  const inForge = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((error) =>
        isRequestError(error)
          ? error
          : isProviderError(error)
            ? blocked(
                "GitHub could not complete " +
                  error.operation +
                  (error.reason ? " (" + error.reason + ")" : "") +
                  ". Reconcile to retry.",
              )
            : blocked("The delivery host could not verify the Git operation. Reconcile to retry."),
      ),
      Effect.scoped,
    );
  const repo = (intent: DeliveryIntent) => intent.repository.slice("github.com/".length);
  const context = (intent: DeliveryIntent) => ({
    remoteName: "origin",
    remoteUrl: `https://${intent.repository}.git`,
    provider: { kind, name: "GitHub", baseUrl: "https://github.com" },
  });
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    vcs.run({
      operation: "codeAgent.delivery.git",
      command: "git",
      cwd,
      args: ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      env: {
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "ssh",
        GIT_CONFIG_COUNT: "0",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_PARAMETERS: undefined,
      },
      timeoutMs: 30_000,
    });
  const heads = Effect.fnUntraced(function* (cwd: string, intent: DeliveryIntent) {
    const { branch, dependency } = intent.candidate;
    const baseBranch = dependency?.targetBranch ?? intent.candidate.baseBranch,
      baseSha = dependency?.targetSha ?? intent.candidate.baseSha;
    if (
      !/^github\.com\/[\w.-]+\/[\w.-]+$/.test(intent.repository) ||
      !/^codeagent\/[0-9a-f]{32}$/.test(branch) ||
      branch === baseBranch
    )
      return yield* blocked("The approved repository or source branch is invalid.");
    yield* git(cwd, ["check-ref-format", "refs/heads/" + baseBranch]);
    if (dependency)
      yield* verifyCandidate(vcs, fs, path, digest, intent.candidate, intent.repository);
    const url = "git@github.com:" + repo(intent) + ".git";
    const sourceRef = "refs/heads/" + branch;
    const targetRef = "refs/heads/" + baseBranch;
    const result = yield* git(cwd, [
      "ls-remote",
      "--heads",
      "--refs",
      "--",
      url,
      sourceRef,
      targetRef,
    ]);
    if (result.stdoutTruncated) return yield* blocked("The remote refs could not be verified.");
    const rows = new Map(
      result.stdout
        .trim()
        .split("\n")
        .map((line) => {
          const [sha, ref] = line.split("\t");
          return [ref, sha] as const;
        }),
    );
    if (rows.get(targetRef) !== baseSha)
      return yield* blocked(
        "The target branch has moved from the approved base; review the changed scope.",
      );
    const source = rows.get(sourceRef);
    if (source !== undefined && source !== intent.candidate.sha)
      return yield* blocked("The source branch has moved; validate and approve its new commit.");
    return { url, sourceRef, source };
  });
  const description = Effect.fnUntraced(function* (
    cwd: string,
    intent: DeliveryIntent,
    number: number,
    update: boolean,
  ) {
    const api = pulls.get(kind);
    if (!api) return yield* blocked("GitHub PR details are unavailable.");
    const input = { cwd, host: "github.com", repository: repo(intent), number };
    if (api.forgetChangeRequestReads) yield* api.forgetChangeRequestReads(input);
    const detail = yield* api.getChangeRequest(input);
    if (detail.headSha !== intent.candidate.sha || detail.number !== number)
      return yield* blocked("The PR changed before its evidence could be checked.");
    const body = reconcileDescription(detail.body, intent);
    if (body === null)
      return yield* blocked(
        "The PR has no unique evidence record for this request; resolve the ownership conflict.",
      );
    if (body === detail.body) return;
    if (!update || !api.updateChangeRequest)
      return yield* blocked("The PR evidence does not match the current approval.");
    yield* api.updateChangeRequest({ ...input, body });
  });
  const ensurePull = Effect.fn("DeliveryForge.ensurePull")(function* (intent: DeliveryIntent) {
    const cwd = yield* fs.makeTempDirectoryScoped();
    const provider = yield* providers.get(kind);
    const ctx = context(intent);
    const repository = repo(intent);
    const { candidate } = intent;
    if (
      !provider.createsChangeRequestsIn ||
      !(yield* provider.createsChangeRequestsIn({ cwd, context: ctx, repository }))
    )
      return yield* blocked("The host's PR destination differs from the approved repository.");
    const remote = yield* heads(cwd, intent);
    if (remote.source === undefined) {
      const id = candidate.branch.slice("codeagent/".length);
      const local = yield* development.executionSnapshot(id);
      if (local.sha !== candidate.sha || local.dirty || local.workspace !== candidate.worktree)
        return yield* blocked("The assigned worktree no longer has the clean approved candidate.");
      // A lease on an absent ref is create-only, including when another host races this push.
      yield* git(local.workspace, [
        "push",
        "--force-with-lease=" + remote.sourceRef + ":",
        "--",
        remote.url,
        candidate.sha + ":" + remote.sourceRef,
      ]);
      if ((yield* heads(cwd, intent)).source !== candidate.sha)
        return yield* blocked("The push could not be verified at the approved source ref.");
    }
    const lookup = () =>
      provider
        .listChangeRequests({
          cwd,
          context: ctx,
          state: "open",
          repository,
          limit: 100,
          headSelector: repository.split("/")[0] + ":" + candidate.branch,
        })
        .pipe(Effect.map((rows) => rows.filter((row) => matchingBranches(intent, row))));
    const before = yield* lookup();
    if (before.length === 0) {
      const bodyFile = path.join(cwd, "description.md");
      yield* fs.writeFileString(
        bodyFile,
        [candidate.summary, "", ...receiptLines(intent)].join("\n"),
      );
      yield* provider.createChangeRequest({
        cwd,
        context: ctx,
        baseRefName: candidate.dependency?.targetBranch ?? candidate.baseBranch,
        headSelector: candidate.branch,
        title: "codeAgent: " + candidate.summary.slice(0, 130),
        bodyFile,
        draft: true,
      });
    }
    const matches = before.length ? before : yield* lookup();
    if (matches.length !== 1 || !matches[0] || matches[0].headSha !== candidate.sha)
      return yield* blocked(
        "A unique open PR for the approved branch and commit could not be verified.",
      );
    if (before.length) yield* description(cwd, intent, matches[0].number, true);
    return matches[0].number;
  }, inForge);
  const observePull = Effect.fn("DeliveryForge.observePull")(function* (
    intent: DeliveryIntent,
    number: number,
  ) {
    const cwd = yield* fs.makeTempDirectoryScoped();
    const remote = yield* heads(cwd, intent);
    if (remote.source !== intent.candidate.sha)
      return yield* blocked("The approved source ref is missing.");
    const provider = yield* providers.get(kind);
    const pull = yield* provider.getChangeRequest({
      cwd,
      context: context(intent),
      reference: `https://${intent.repository}/pull/${number}`,
    });
    if (
      pull.number !== number ||
      !matchingBranches(intent, pull) ||
      pull.headSha !== intent.candidate.sha
    )
      return yield* blocked(
        "The live PR has a different identity, state, branch or source commit.",
      );
    yield* description(cwd, intent, number, false);
    return {
      repository: intent.repository,
      sourceBranch: pull.headRefName,
      targetBranch: pull.baseRefName,
      sourceSha: pull.headSha,
      number: pull.number,
      url: pull.url,
      observedAt: yield* Clock.currentTimeMillis,
    };
  }, inForge);
  return { ensurePull, observePull };
});
export const layer = Layer.effect(DeliveryForge, make);
