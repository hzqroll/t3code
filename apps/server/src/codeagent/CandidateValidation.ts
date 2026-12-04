import {
  CodeAgentCandidate,
  CodeAgentRequestError,
  CodeAgentValidationReceipt,
  CodeAgentValidationRun,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { makeApplicationCheck } from "./CandidateApplicationCheck.ts";
import { CandidateBrowserCheck, emptyCheck } from "./CandidateBrowserCheck.ts";
import { Database } from "./Database.ts";
import { DevelopmentGit } from "./DevelopmentGit.ts";
import { Review } from "./Review.ts";
import { StageError } from "./StageDispatch.ts";

const readCandidate = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      outcome: Schema.Literal("candidate"),
      candidate: CodeAgentCandidate,
    }),
  ),
);
const receiptJson = Schema.fromJsonString(CodeAgentValidationReceipt);
const readReceipt = Schema.decodeUnknownEffect(receiptJson);
const encodeReceipt = Schema.encodeEffect(receiptJson);
const encodeInput = Schema.encodeEffect(Schema.fromJsonString(CodeAgentValidationRun));
const isStageError = Schema.is(StageError);
const isRequestError = Schema.is(CodeAgentRequestError);
const fail = (message: string) => new StageError({ message });

const make = Effect.gen(function* () {
  const db = yield* Database;
  const review = yield* Review;
  const git = yield* DevelopmentGit;
  const browser = yield* CandidateBrowserCheck;
  const application = yield* makeApplicationCheck;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const boot = Hex.encode(yield* random.randomBytes(16));
  const hash = (bytes: Uint8Array) =>
    digest.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode));
  const protect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((error) =>
        isRequestError(error)
          ? error
          : new CodeAgentRequestError({
              reason: "stage-unavailable",
              message: isStageError(error)
                ? error.message
                : "The candidate verification could not be recorded.",
            }),
      ),
    );

  const candidateFor = (requestId: string, version: number) => db<{ id: string; result: string }>`
    SELECT a.id, a.result FROM development_attempt a
    WHERE a.request_id=${requestId} AND a.route_version=${version} AND a.kind='author'
      AND a.result IS NOT NULL AND a.route_version=(
        SELECT MAX(version) FROM development_route WHERE request_id=a.request_id
      )`;
  const reserve = Effect.fn("CodeAgentValidation.reserve")(function* (
    session: AuthenticatedSession,
    input: CodeAgentValidationRun,
  ) {
    yield* review.authorize(session);
    const payload = yield* encodeInput(input);
    const [prior] = yield* db<{
      payload: string;
      round: number;
      attemptId: string;
      receipt: string | null;
      boot: string;
    }>`SELECT payload,round,attempt_id AS attemptId,receipt_json AS receipt,boot
      FROM development_check WHERE command_id=${input.commandId}`;
    if (prior && prior.payload !== payload)
      return yield* fail("This verification command belongs to a different execution.");
    if (prior?.receipt)
      return { kind: "replay" as const, receipt: yield* readReceipt(prior.receipt) };
    if (prior?.boot === boot) return yield* fail("This verification is already running.");

    const [record] = yield* candidateFor(input.requestId, input.routeVersion);
    if (!record || (prior && record.id !== prior.attemptId))
      return yield* fail("Select the current approved route and its candidate.");
    const { candidate } = yield* readCandidate(record.result).pipe(
      Effect.mapError(() => fail("This task has no candidate commit.")),
    );
    if (candidate.sha !== input.candidateSha)
      return yield* fail("The supplied commit does not match the saved candidate.");
    const round =
      prior?.round ??
      (yield* db<{ next: number }>`
      SELECT COALESCE(MAX(round),0)+1 AS next FROM development_check WHERE attempt_id=${record.id}`)[0]!
        .next;
    if (prior) {
      yield* db`UPDATE development_check SET boot=${boot} WHERE command_id=${input.commandId} AND receipt_json IS NULL`;
    } else {
      yield* db`INSERT INTO development_check(command_id,attempt_id,round,payload,boot)
        VALUES(${input.commandId},${record.id},${round},${payload},${boot})`;
    }
    return { kind: "new" as const, round, attemptId: record.id, candidate };
  }, db.withTransaction);

  const run = Effect.fn("CodeAgentValidation.run")(function* (
    session: AuthenticatedSession,
    input: CodeAgentValidationRun,
  ) {
    const slot = yield* reserve(session, input);
    if (slot.kind === "replay") return slot.receipt;
    const startedAt = yield* Clock.currentTimeMillis;
    const toCheck = Effect.gen(function* () {
      const start = yield* git.executionSnapshot(slot.attemptId);
      if (start.sha !== slot.candidate.sha || start.workspace !== slot.candidate.worktree)
        return { ...emptyCheck, reason: "wrong-checkout" as const };
      if (start.dirty) return { ...emptyCheck, reason: "dirty-worktree" as const };
      const result =
        "kind" in input.criterion
          ? yield* application(slot.attemptId, slot.candidate, input.criterion)
          : yield* browser.run(
              slot.attemptId,
              { sha: start.sha, tree: start.tree },
              input.criterion,
            );
      const end = yield* git.executionSnapshot(slot.attemptId);
      if (end.sha !== start.sha || end.tree !== start.tree || end.workspace !== start.workspace)
        return { ...result, reason: "wrong-checkout" as const };
      if (end.dirty) return { ...result, reason: "dirty-worktree" as const };
      return result;
    }).pipe(
      Effect.orElseSucceed(() => ({ ...emptyCheck, reason: "runtime-unavailable" as const })),
    );

    const finish = Effect.fnUntraced(function* (check: Effect.Success<typeof toCheck>) {
      const [active] = yield* candidateFor(input.requestId, input.routeVersion);
      const { png, ...observations } = check;
      const image = png !== null && png.length > 0 && png.length <= 2_800_000 ? png : null;
      const reason =
        active?.id !== slot.attemptId
          ? "superseded"
          : (check.reason ??
            (image === null && !("script" in check) ? "browser-assertion-failed" : null));
      const receipt: CodeAgentValidationReceipt = {
        id: input.commandId,
        requestId: input.requestId,
        routeVersion: input.routeVersion,
        candidateSha: slot.candidate.sha,
        round: slot.round,
        criterion: input.criterion,
        startedAt,
        completedAt: yield* Clock.currentTimeMillis,
        ...observations,
        reason,
        status: reason === null ? "recorded" : "diagnostic",
        imageSha: image === null ? null : yield* hash(image),
      };
      const encoded = yield* encodeReceipt(receipt);
      yield* db`UPDATE development_check SET receipt_json=${encoded},png=${image}
        WHERE command_id=${input.commandId} AND boot=${boot} AND receipt_json IS NULL`;
      return receipt;
    }, db.withTransaction);
    return yield* toCheck.pipe(
      Effect.flatMap(finish),
      Effect.onInterrupt(() =>
        finish({ ...emptyCheck, reason: "runtime-unavailable" }).pipe(Effect.ignore),
      ),
    );
  }, protect);
  const list = Effect.fn("CodeAgentValidation.list")(function* (
    session: AuthenticatedSession,
    requestId: string,
  ) {
    yield* review.authorize(session);
    const rows = yield* db<{ receipt: string }>`
      SELECT c.receipt_json AS receipt FROM development_check c JOIN development_attempt a ON a.id=c.attempt_id
      WHERE a.request_id=${requestId} AND c.receipt_json IS NOT NULL ORDER BY c.rowid`;
    return yield* Effect.forEach(rows, ({ receipt }) => readReceipt(receipt));
  }, protect);
  const image = Effect.fn("CodeAgentValidation.image")(function* (
    session: AuthenticatedSession,
    id: string,
  ) {
    yield* review.authorize(session);
    const [row] = yield* db<{ png: Uint8Array; receipt: string }>`
      SELECT png, receipt_json AS receipt FROM development_check WHERE command_id=${id} AND png IS NOT NULL`;
    if (!row) return yield* fail("This execution has no saved image.");
    const receipt = yield* readReceipt(row.receipt);
    const sha256 = yield* hash(row.png);
    if (sha256 !== receipt.imageSha)
      return yield* fail("The verification image does not match its receipt.");
    return { sha256, data: Base64.encode(row.png) };
  }, protect);
  return { run, list, image };
});

export class CandidateValidation extends Context.Service<
  CandidateValidation,
  Effect.Success<typeof make>
>()("t3/codeagent/CandidateValidation") {}
export const layer = Layer.effect(CandidateValidation, make);
