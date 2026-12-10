import {
  CodeAgentAcceptancePlan,
  CodeAgentCandidate,
  CodeAgentRequestError,
  CodeAgentValidationCriterion,
  CodeAgentValidationReceipt,
  CommandId,
  type CodeAgentAcceptanceCommand,
  type CodeAgentAcceptanceReport,
  type CodeAgentAcceptanceRound,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";
import { CandidateValidation } from "./CandidateValidation.ts";
import { Database } from "./Database.ts";
import { Deployment } from "./Deployment.ts";
import { capture } from "./DeliveryTarget.ts";
import {
  approvedFullBrief,
  minimumGovernanceRounds,
  readGovernanceBaseline,
  selectedGovernanceCases,
} from "./GovernanceBaseline.ts";
import {
  acceptanceCaptureCommand,
  acceptanceParent,
  captureAcceptanceFinding,
  evidenceLinks,
} from "./KnowledgeCaptureEvidence.ts";
import { Review } from "./Review.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeCriterion = Schema.encodeEffect(Schema.fromJsonString(CodeAgentValidationCriterion));
const encodePlan = Schema.encodeEffect(Schema.fromJsonString(CodeAgentAcceptancePlan));
const readPlan = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeAgentAcceptancePlan));
const readCandidate = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ outcome: Schema.Literal("candidate"), candidate: CodeAgentCandidate }),
  ),
);
const readReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeAgentValidationReceipt));
const conflict = (message: string) =>
  new CodeAgentRequestError({ reason: "stale-revision", message });
const isRequestError = Schema.is(CodeAgentRequestError);
const protect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((e) =>
      isRequestError(e)
        ? e
        : new CodeAgentRequestError({
            reason: "stage-unavailable",
            message: "The acceptance records could not be verified.",
          }),
    ),
  );
interface Baseline {
  id: string;
  request_id: string;
  attempt_id: string;
  plan_json: string;
  repository: string | null;
  deployment_hash: string | null;
  governance_hash: string;
  payload: string;
}
interface Round {
  id: string;
  number: number;
  nonce: string;
}
type Decision = NonNullable<CodeAgentAcceptanceReport["decision"]>;

const make = Effect.gen(function* () {
  const db = yield* Database;
  const review = yield* Review;
  const validation = yield* CandidateValidation;
  const vcs = yield* VcsProcess;
  const deployments = yield* Deployment;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const hash = (value: string | Uint8Array) =>
    digest
      .digest(Digest.sha256, typeof value === "string" ? new TextEncoder().encode(value) : value)
      .pipe(Effect.map(Hex.encode));
  const latest = (id: string) =>
    db<Baseline>`SELECT * FROM acceptance_baseline WHERE request_id=${id} ORDER BY rowid DESC LIMIT 1`;
  const currentCandidate = Effect.fnUntraced(function* (id: string, route: number) {
    const [row] = yield* db<{
      id: string;
      result: string;
    }>`SELECT a.id,a.result FROM development_attempt a WHERE a.request_id=${id}
      AND a.route_version=${route} AND a.route_version=(SELECT MAX(version) FROM development_route WHERE request_id=${id})
      AND a.kind='author' AND a.result IS NOT NULL`;
    if (!row) return null;
    const outcome = yield* readCandidate(row.result).pipe(Effect.option);
    return outcome._tag === "Some" ? { id: row.id, candidate: outcome.value.candidate } : null;
  });
  const governanceHash = Effect.fnUntraced(function* (
    requestId: string,
    version: number,
    candidateSha: string,
  ) {
    const snapshot = yield* readGovernanceBaseline(db, requestId, version);
    return yield* hash(
      yield* encode({
        ...snapshot,
        cases: (yield* selectedGovernanceCases(db, requestId, version, candidateSha)).map(
          ({ scope, key, version: revision, invalidatedByQuarantine }) => ({
            scope,
            key,
            revision,
            invalidatedByQuarantine,
          }),
        ),
        uses: snapshot.uses
          .filter((use) => use.receiptId === null)
          .map(({ proposalId, candidateSha, citation }) => ({
            proposalId,
            candidateSha,
            citation,
          })),
      }),
    );
  });
  const assess = Effect.fnUntraced(function* (base: Baseline) {
    const plan = yield* readPlan(base.plan_json);
    const active = yield* currentCandidate(base.request_id, plan.routeVersion);
    const blockers: string[] = [];
    const deployment = yield* deployments
      .current(base.request_id, plan.routeVersion)
      .pipe(Effect.result);
    if (
      deployment._tag === "Failure" ||
      (deployment.success?.fingerprint ?? null) !== base.deployment_hash
    )
      blockers.push("deployment-plan-changed");
    const [dependency] = yield* db<{
      fingerprint: string;
    }>`SELECT fingerprint FROM acceptance_dependency WHERE baseline_id=${base.id}`;
    if (
      active?.id !== base.attempt_id ||
      active?.candidate.sha !== plan.candidateSha ||
      (active?.candidate.dependency?.fingerprint ?? null) !== (dependency?.fingerprint ?? null)
    )
      blockers.push("candidate-changed");
    else if (
      (yield* capture(db, vcs, base.request_id, plan.routeVersion, active.candidate)) !==
      base.repository
    )
      blockers.push("delivery-target-changed");
    if (
      (yield* governanceHash(base.request_id, plan.routeVersion, plan.candidateSha)) !==
      base.governance_hash
    )
      blockers.push("asset-or-design-baseline-changed");
    const records =
      yield* db<Round>`SELECT id,number,nonce FROM acceptance_round WHERE baseline_id=${base.id} ORDER BY number`;
    const rounds: CodeAgentAcceptanceRound[] = [];
    const defects = new Set<number>();
    const manifest: string[] = [];
    let validRounds = 0;
    let previousBuild: string | null = null;
    for (const record of records) {
      const errors: string[] = [];
      const receiptIds: string[] = [];
      const builds: string[] = [];
      let reset = false;
      let failure = false;
      let incomplete = false;
      for (const [index, criterion] of plan.conditions.entries()) {
        const id = CommandId.make(record.nonce + "-" + index);
        const [row] = yield* db<{
          receipt_json: string | null;
          png: Uint8Array | null;
        }>`SELECT receipt_json,png FROM development_check WHERE command_id=${id} AND attempt_id=${base.attempt_id}`;
        if (!row?.receipt_json) {
          errors.push("missing-execution:" + index);
          incomplete = true;
          continue;
        }
        const decoded = yield* readReceipt(row.receipt_json).pipe(Effect.result);
        if (decoded._tag === "Failure") {
          errors.push("unreadable-evidence:" + index);
          reset = true;
          continue;
        }
        const receipt = decoded.success;
        receiptIds.push(id);
        manifest.push(yield* hash(row.receipt_json));
        if (
          receipt.id !== id ||
          receipt.requestId !== base.request_id ||
          receipt.routeVersion !== plan.routeVersion ||
          receipt.candidateSha !== plan.candidateSha ||
          (yield* encodeCriterion(criterion)) !== (yield* encodeCriterion(receipt.criterion))
        ) {
          errors.push("execution-mismatch:" + index);
          reset = true;
          continue;
        }
        if (receipt.status !== "recorded") {
          const reason = receipt.reason ?? "missing-evidence";
          errors.push(reason + ":" + index);
          if (
            ["browser-assertion-failed", "api-assertion-failed", "script-failed"].includes(reason)
          ) {
            defects.add(index);
            failure = true;
            reset = true;
          }
          if (
            ["wrong-runtime-version", "wrong-checkout", "superseded", "dirty-worktree"].includes(
              reason,
            )
          )
            reset = true;
          continue;
        }
        if (
          receipt.observedStart?.sha !== plan.candidateSha ||
          receipt.observedEnd?.sha !== plan.candidateSha ||
          receipt.observedStart.tree !== receipt.observedEnd.tree
        ) {
          errors.push("runtime-version-changed:" + index);
          reset = true;
          continue;
        }
        const script = receipt.script;
        const readable =
          "kind" in criterion
            ? script &&
              script.profileSha256 === criterion.profileSha256 &&
              script.buildExit === 0 &&
              script.testExit === 0 &&
              script.artifactSha256 &&
              script.responseSha256 &&
              (yield* hash(script.output)) === script.outputSha256
            : row.png &&
              (yield* hash(row.png)) === receipt.imageSha &&
              receipt.samePage &&
              receipt.after?.text === criterion.after &&
              receipt.after.disabled === criterion.disableAfter;
        if (!readable) {
          errors.push("unreadable-evidence:" + index);
          reset = true;
          continue;
        }
        builds.push(receipt.observedStart.tree, script?.artifactSha256 ?? "");
        defects.delete(index);
      }
      if (base.deployment_hash) {
        const observation = yield* deployments.closedRound(
          base.request_id,
          plan.routeVersion,
          record.id,
        );
        if (observation.versionFingerprint) builds.push(observation.versionFingerprint);
        if (!observation.valid) {
          if (observation.blockers.includes("deployment-window-missing")) incomplete = true;
          errors.push(...observation.blockers);
          reset = true;
        }
      }
      if (reset) validRounds = 0;
      if (!errors.length && !defects.size) {
        const build = yield* encode(builds);
        if (previousBuild !== null && previousBuild !== build) validRounds = 0;
        previousBuild = build;
        validRounds++;
      }
      rounds.push({
        id: record.id,
        number: record.number,
        status: failure
          ? "failed"
          : incomplete
            ? "incomplete"
            : errors.length
              ? "blocked"
              : "passed",
        receiptIds,
        blockers: errors,
      });
    }
    for (const index of defects) blockers.push("open-defect:" + index);
    if (rounds.at(-1)?.status !== "passed")
      blockers.push(...(rounds.at(-1)?.blockers ?? ["no-complete-round"]));
    if (validRounds < plan.targetRounds) blockers.push("insufficient-rounds");
    const reportHash = yield* hash(
      yield* encode([
        base.id,
        base.plan_json,
        base.governance_hash,
        base.repository,
        rounds,
        manifest,
        blockers,
        ...(dependency ? [dependency.fingerprint] : []),
      ]),
    );
    const [decision] =
      yield* db<Decision>`SELECT id,decision,report_hash AS reportHash,note,at FROM acceptance_decision WHERE baseline_id=${base.id}`;
    return {
      requestId: base.request_id,
      baselineId: base.id,
      plan,
      repository: base.repository,
      rounds,
      validRounds,
      blockers,
      reportHash,
      decision: decision ?? null,
    } satisfies CodeAgentAcceptanceReport;
  });
  const report = Effect.fnUntraced(function* (id: string) {
    const [base] = yield* latest(id);
    if (base) return yield* assess(base);
    return {
      requestId: id,
      baselineId: null,
      plan: null,
      repository: null,
      rounds: [],
      validRounds: 0,
      blockers: ["baseline-required"],
      reportHash: null,
      decision: null,
    } satisfies CodeAgentAcceptanceReport;
  });
  const read = Effect.fn("FinalAcceptance.read")(
    function* (
      s: AuthenticatedSession,
      { requestId, baselineId }: { requestId: string; baselineId?: string },
    ) {
      yield* review.authorize(s);
      const baselines = yield* db<{
        id: string;
      }>`SELECT id FROM acceptance_baseline WHERE request_id=${requestId} ORDER BY rowid DESC`;
      let state: CodeAgentAcceptanceReport;
      if (baselineId) {
        const [base] =
          yield* db<Baseline>`SELECT * FROM acceptance_baseline WHERE request_id=${requestId} AND id=${baselineId}`;
        if (!base) return yield* conflict("This acceptance baseline is unavailable.");
        state = yield* assess(base);
      } else state = yield* report(requestId);
      const links = state.baselineId
        ? yield* evidenceLinks(db, requestId, acceptanceParent(state.baselineId))
        : [];
      return {
        ...state,
        earlierBaselines: baselines.slice(1).map((b) => b.id),
        captureDrafts: links.map((l) => ({ receiptId: l.record, draftId: l.draftId })),
      };
    },
    db.withTransaction,
    protect,
  );
  type AwaitedReport = Effect.Success<ReturnType<typeof assess>>;
  const captureFinding = Effect.fnUntraced(function* (
    base: Baseline,
    state: AwaitedReport,
    reportHash: string,
    finding: Extract<CodeAgentAcceptanceCommand, { action: "capture-receipt" }>["finding"],
    actor: string,
    commandId: CommandId,
  ) {
    if (state.reportHash !== reportHash)
      return yield* conflict("Reload the report before capturing this finding.");
    const round = state.rounds.find((r) => r.id === finding.roundId);
    if (!round?.receiptIds.includes(finding.receiptId))
      return yield* conflict("This receipt does not belong to the selected acceptance round.");
    const [row] = yield* db<{
      receipt: string;
      projectId: string;
      nonce: string;
    }>`SELECT c.receipt_json AS receipt,r.project_id AS projectId,ar.nonce
      FROM development_check c JOIN development_request r ON r.id=${base.request_id}
      JOIN acceptance_round ar ON ar.baseline_id=${base.id} AND ar.id=${finding.roundId}
      WHERE c.command_id=${finding.receiptId} AND c.attempt_id=${base.attempt_id} AND c.receipt_json IS NOT NULL`;
    if (!row) return yield* conflict("The source receipt is unavailable.");
    const receipt = yield* readReceipt(row.receipt);
    const index = state.plan.conditions.findIndex(
      (_, i) => row.nonce + "-" + i === finding.receiptId,
    );
    const criterion = state.plan.conditions[index];
    if (
      !criterion ||
      receipt.id !== finding.receiptId ||
      receipt.requestId !== base.request_id ||
      receipt.routeVersion !== state.plan.routeVersion ||
      receipt.candidateSha !== state.plan.candidateSha ||
      (yield* encodeCriterion(criterion)) !== (yield* encodeCriterion(receipt.criterion))
    )
      return yield* conflict("The receipt no longer matches its recorded candidate and condition.");
    yield* captureAcceptanceFinding(
      db,
      row.projectId,
      base.id,
      round.id,
      reportHash,
      receipt,
      row.receipt,
      finding,
      actor,
      commandId,
    );
  });
  const reserve = Effect.fnUntraced(function* (
    s: AuthenticatedSession,
    input: CodeAgentAcceptanceCommand,
  ) {
    yield* review.authorize(s);
    if (input.action === "capture-receipt") {
      const payload = yield* encode(input);
      if (
        yield* acceptanceCaptureCommand(
          db,
          input.commandId,
          input.requestId,
          s.sessionId,
          payload,
          false,
        )
      )
        return;
      const [base] =
        yield* db<Baseline>`SELECT * FROM acceptance_baseline WHERE request_id=${input.requestId} AND id=${input.baselineId}`;
      if (!base) return yield* conflict("This acceptance baseline is unavailable.");
      yield* captureFinding(
        base,
        yield* assess(base),
        input.reportHash,
        input.finding,
        s.sessionId,
        input.commandId,
      );
      yield* acceptanceCaptureCommand(
        db,
        input.commandId,
        input.requestId,
        s.sessionId,
        payload,
        true,
      );
      return;
    }
    const [base] = yield* latest(input.requestId);
    if (input.action === "freeze") {
      const payload = yield* encode(input);
      const [prior] =
        yield* db<Baseline>`SELECT * FROM acceptance_baseline WHERE id=${input.commandId}`;
      if (prior?.payload === payload) return;
      if (prior || (base?.id ?? null) !== input.expectedBaseline)
        return yield* conflict("The acceptance baseline has changed.");
      const plan = input.plan;
      const [route] = yield* db<{
        route: string;
      }>`SELECT route FROM development_route WHERE request_id=${input.requestId} AND version=${plan.routeVersion}`;
      if (route?.route === "full") yield* approvedFullBrief(db, input.requestId, plan.routeVersion);
      const active = yield* currentCandidate(input.requestId, plan.routeVersion);
      if (!active || active.candidate.sha !== plan.candidateSha)
        return yield* conflict("Select the current candidate.");
      const conditions = yield* Effect.forEach(plan.conditions, (criterion) =>
        encodeCriterion(criterion),
      );
      const coverage = new Set(conditions);
      if (coverage.size !== plan.conditions.length)
        return yield* conflict("Each required condition must be distinct.");
      const cases = yield* selectedGovernanceCases(
        db,
        input.requestId,
        plan.routeVersion,
        plan.candidateSha,
      );
      for (const selected of cases) {
        if (selected.invalidatedByQuarantine)
          return yield* conflict(
            "Replace the quarantined case and refresh its snapshot: " + selected.key,
          );
        if (!coverage.has(yield* encodeCriterion(selected.criterion)))
          return yield* conflict("Include the selected regression case: " + selected.key);
      }
      if (
        plan.targetRounds < (yield* minimumGovernanceRounds(db, input.requestId, plan.routeVersion))
      )
        return yield* conflict("The target is below the approved policy.");
      const repository = yield* capture(
        db,
        vcs,
        input.requestId,
        plan.routeVersion,
        active.candidate,
      );
      const deployment = yield* deployments.current(input.requestId, plan.routeVersion);
      if (
        deployment &&
        !deployment.candidates.some(
          (item) =>
            item.candidate.sha === plan.candidateSha &&
            item.candidate.repositoryId === active.candidate.repositoryId,
        )
      )
        return yield* conflict("Include the request candidate in the deployment plan.");
      const governance = yield* governanceHash(
        input.requestId,
        plan.routeVersion,
        plan.candidateSha,
      );
      yield* db`INSERT INTO acceptance_baseline(id,request_id,attempt_id,plan_json,deployment_hash,repository,governance_hash,owner_subject,created_at,payload)
        VALUES(${input.commandId},${input.requestId},${active.id},${yield* encodePlan(plan)},${deployment?.fingerprint ?? null},${repository},${governance},${s.subject},${yield* Clock.currentTimeMillis},${payload})`;
      if (active.candidate.dependency)
        yield* db`INSERT INTO acceptance_dependency(baseline_id,fingerprint) VALUES(${input.commandId},${active.candidate.dependency.fingerprint})`;
      return;
    }
    if (!base || base.id !== input.baselineId)
      return yield* conflict("Reload the current baseline.");
    const state = yield* assess(base);
    if (input.action === "decide") {
      const payload = input.reusableConclusion ? yield* encode(input) : null;
      const marked = yield* acceptanceCaptureCommand(
        db,
        input.commandId,
        input.requestId,
        s.sessionId,
        payload,
        false,
      );
      if (
        state.decision?.id === input.commandId &&
        state.decision.reportHash === input.reportHash &&
        state.decision.decision === input.decision &&
        state.decision.note === input.note
      ) {
        if (Boolean(payload) !== marked)
          return yield* conflict(
            "This decision was already recorded with different capture details.",
          );
        return;
      }
      if (
        state.decision ||
        state.reportHash !== input.reportHash ||
        (input.decision === "approve" && state.blockers.length)
      )
        return yield* conflict("Review the current evidence and resolve the listed blockers.");
      if (input.reusableConclusion) {
        yield* captureFinding(
          base,
          state,
          input.reportHash,
          input.reusableConclusion,
          s.sessionId,
          input.commandId,
        );
        yield* acceptanceCaptureCommand(
          db,
          input.commandId,
          input.requestId,
          s.sessionId,
          payload,
          true,
        );
      }
      yield* db`INSERT INTO acceptance_decision VALUES(${input.commandId},${base.id},${state.reportHash},${input.decision},${input.note},${yield* Clock.currentTimeMillis},${s.subject},${s.sessionId})`;
      return;
    }
    const [existing] = yield* db<
      Round & { baseline_id: string }
    >`SELECT * FROM acceptance_round WHERE id=${input.commandId}`;
    if (existing && existing.baseline_id !== base.id)
      return yield* conflict("This execution belongs to another baseline.");
    if (existing && state.rounds.find((r) => r.id === existing.id)?.status !== "incomplete") return;
    if (
      state.decision ||
      state.blockers.some((b) =>
        [
          "candidate-changed",
          "delivery-target-changed",
          "asset-or-design-baseline-changed",
          "deployment-plan-changed",
        ].includes(b),
      )
    )
      return yield* conflict("Freeze a new acceptance baseline.");
    if (!existing && state.rounds.at(-1)?.status === "incomplete")
      return yield* conflict("Resume the unfinished round first.");
    const nonce = existing?.nonce ?? Hex.encode(yield* random.randomBytes(20));
    if (!existing)
      yield* db`INSERT INTO acceptance_round VALUES(${input.commandId},${base.id},${state.rounds.length + 1},${nonce})`;
    return { nonce, plan: state.plan };
  }, db.withTransaction);
  const write = Effect.fn("FinalAcceptance.write")(function* (
    s: AuthenticatedSession,
    input: CodeAgentAcceptanceCommand,
  ) {
    const run = yield* reserve(s, input);
    if (run) {
      yield* deployments.begin(input.requestId, run.plan.routeVersion, input.commandId);
      for (const [index, criterion] of run.plan.conditions.entries()) {
        yield* validation.run(s, {
          commandId: CommandId.make(run.nonce + "-" + index),
          requestId: input.requestId,
          routeVersion: run.plan.routeVersion,
          candidateSha: run.plan.candidateSha,
          criterion,
        });
      }
      yield* deployments.finish(input.requestId, run.plan.routeVersion, input.commandId);
    }
    return yield* read(s, {
      requestId: input.requestId,
      ...(input.action === "capture-receipt" ? { baselineId: input.baselineId } : {}),
    });
  }, protect);
  const approved = Effect.fn("FinalAcceptance.approved")(
    function* (s: AuthenticatedSession, requestId: string) {
      yield* review.authorize(s);
      const [base] = yield* latest(requestId);
      if (!base) return yield* conflict("A final owner approval is required.");
      const state = yield* assess(base);
      if (
        state.blockers.length ||
        state.decision?.decision !== "approve" ||
        state.decision.reportHash !== state.reportHash
      )
        return yield* conflict("The current candidate and evidence require final approval.");
      const active = yield* currentCandidate(requestId, state.plan.routeVersion);
      if (!active) return yield* conflict("The accepted candidate is unavailable.");
      const deployment = yield* deployments.current(requestId, state.plan.routeVersion);
      return {
        requestId,
        routeVersion: state.plan.routeVersion,
        baselineId: base.id,
        reportHash: state.reportHash,
        candidate: active.candidate,
        candidates: deployment?.candidates ?? [
          { candidate: active.candidate, repository: base.repository },
        ],
        receiptIds: state.rounds
          .filter((r) => r.status === "passed")
          .slice(-state.plan.targetRounds)
          .flatMap((r) => r.receiptIds),
        decisionId: state.decision.id,
      };
    },
    db.withTransaction,
    protect,
  );
  return { read, write, approved };
});
export class FinalAcceptance extends Context.Service<
  FinalAcceptance,
  Effect.Success<typeof make>
>()("t3/codeagent/FinalAcceptance") {}
export const layer = Layer.effect(FinalAcceptance, make);
