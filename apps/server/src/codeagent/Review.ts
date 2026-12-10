import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import {
  AuthOrchestrationOperateScope,
  sessionGrantsScope,
  type CodeAgentDecideInput,
  type CodeAgentReceipt,
  CodeAgentRequestError,
  type CodeAgentReview,
  type CodeAgentRevision,
  type CodeAgentReviseInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlError from "effect/sql/SqlError";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { Database } from "./Database.ts";

const DAY = 86_400_000;
const sample =
  "Workstation acceptance\n\nOpen the workbench on the web and desktop. Confirm that both clients show the same host ID and protocol version. Disconnect each client, restore the connection, and read the host status again.";
const encodeKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Int]))),
);
const failure = (reason: CodeAgentRequestError["reason"], message: string) =>
  new CodeAgentRequestError({ reason, message });
const ownerRequired = () =>
  failure("owner-required", "An active paired owner session is required.");
const invalidCode = () =>
  failure("invalid-code", "The owner pairing code is invalid or has expired.");
const stale = () =>
  failure("stale-revision", "The reviewed revision has changed or expired. Reload the artifact.");
const canPair = (s: AuthenticatedSession) =>
  sessionGrantsScope({ authenticated: true, scopes: s.scopes }, AuthOrchestrationOperateScope) &&
  (s.subject === "desktop-bootstrap" ||
    s.subject === "one-time-token" ||
    s.subject === "cloud-connect") &&
  (s.method === "browser-session-cookie" ||
    s.method === "dpop-access-token" ||
    s.subject === "desktop-bootstrap");
const live = (s: AuthenticatedSession, now: number) =>
  !s.expiresAt || DateTime.toEpochMillis(s.expiresAt) > now;

const protect = <A, R>(effect: Effect.Effect<A, CodeAgentRequestError | SqlError.SqlError, R>) =>
  effect.pipe(
    Effect.catchTags({
      SqlError: () =>
        Effect.fail(failure("storage-unavailable", "The review database is unavailable.")),
    }),
  );

interface RevisionRow {
  revision: number;
  bodyHash: string;
  body: string;
  expiresAt: number;
  commandId: CodeAgentReceipt["commandId"] | null;
  decision: CodeAgentReceipt["decision"] | null;
  note: string | null;
  decidedAt: number | null;
}

const toRevision = (r: RevisionRow): CodeAgentRevision => ({
  revision: r.revision,
  bodyHash: r.bodyHash,
  body: r.body,
  expiresAt: r.expiresAt,
  receipt:
    r.commandId && r.decision && r.decidedAt !== null
      ? {
          revision: r.revision,
          bodyHash: r.bodyHash,
          commandId: r.commandId,
          decision: r.decision,
          note: r.note ?? "",
          decidedAt: r.decidedAt,
        }
      : null,
});

const make = Effect.gen(function* () {
  const sql = yield* Database;
  const digester = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const cryptoFailure = () =>
    failure("storage-unavailable", "The host could not secure the review request.");
  const hash = (value: string) =>
    digester
      .digest(Digest.sha256, new TextEncoder().encode(value))
      .pipe(Effect.map(Hex.encode), Effect.mapError(cryptoFailure));
  const start = yield* Clock.currentTimeMillis;
  yield* sql`INSERT OR IGNORE INTO artifact_revision(revision, body_hash, body, expires_at)
    VALUES(1, ${yield* hash(sample)}, ${sample}, ${start + 7 * DAY})`;
  const revisions = sql`SELECT r.revision, r.body_hash AS bodyHash, r.body, r.expires_at AS expiresAt,
      d.command_id AS commandId, d.decision, d.note, d.decided_at AS decidedAt
    FROM artifact_revision r LEFT JOIN approval_decision d ON r.revision = d.revision`;
  const active = Effect.fnUntraced(function* (s: AuthenticatedSession, now: number) {
    if (!canPair(s) || !live(s, now)) return false;
    const rows = yield* sql`SELECT 1 FROM owner_session_grant WHERE session_id = ${s.sessionId}
      AND subject = ${s.subject} AND scope = 'global' AND revoked_at IS NULL AND expires_at > ${now}`;
    return rows.length > 0;
  });
  const requireOwner = Effect.fnUntraced(function* (s: AuthenticatedSession, now: number) {
    if (!(yield* active(s, now))) return yield* ownerRequired();
  });
  const anyOwner = Effect.fnUntraced(function* (now: number) {
    const rows =
      yield* sql`SELECT 1 FROM owner_session_grant WHERE revoked_at IS NULL AND expires_at > ${now} LIMIT 1`;
    return rows.length > 0;
  });
  const issue = Effect.fnUntraced(function* (issuer: string | null, now: number) {
    const code = yield* random
      .randomBytes(24)
      .pipe(Effect.map(Hex.encode), Effect.mapError(cryptoFailure));
    const expiresAt = now + 10 * 60_000;
    yield* sql`DELETE FROM owner_pairing WHERE issuer IS ${issuer} OR expires_at <= ${now}`;
    yield* sql`INSERT INTO owner_pairing(digest, issuer, expires_at) VALUES(${yield* hash(code)}, ${issuer}, ${expiresAt})`;
    return { code, expiresAt };
  });
  const bootstrap = Effect.fn("CodeAgentReview.bootstrap")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      if (yield* anyOwner(now))
        return yield* failure(
          "already-paired",
          "An owner already exists. Invite this device from a paired workbench.",
        );
      return yield* issue(null, now);
    },
    sql.withTransaction,
    protect,
  );
  const invite = Effect.fn("CodeAgentReview.invite")(
    function* (s: AuthenticatedSession) {
      const now = yield* Clock.currentTimeMillis;
      yield* requireOwner(s, now);
      return yield* issue(s.sessionId, now);
    },
    sql.withTransaction,
    protect,
  );
  const claim = Effect.fn("CodeAgentReview.claim")(
    function* (s: AuthenticatedSession, code: string) {
      const now = yield* Clock.currentTimeMillis;
      if (!canPair(s) || !live(s, now)) return yield* ownerRequired();
      const [ticket] = yield* sql<{ issuer: string | null }>`SELECT issuer FROM owner_pairing
      WHERE digest = ${yield* hash(code)} AND expires_at > ${now}`;
      if (!ticket) return yield* invalidCode();
      if (ticket.issuer === null) {
        if (yield* anyOwner(now)) return yield* invalidCode();
      } else {
        const issuers =
          yield* sql`SELECT 1 FROM owner_session_grant WHERE session_id = ${ticket.issuer}
        AND revoked_at IS NULL AND expires_at > ${now}`;
        if (!issuers.length) return yield* invalidCode();
      }
      if (yield* active(s, now))
        return yield* failure("already-paired", "This session is already paired.");
      const expires = Math.min(
        now + 30 * DAY,
        s.expiresAt ? DateTime.toEpochMillis(s.expiresAt) : Infinity,
      );
      yield* sql`INSERT INTO owner_session_grant(session_id, subject, scope, expires_at, revoked_at)
      VALUES(${s.sessionId}, ${s.subject}, 'global', ${expires}, NULL)
      ON CONFLICT(session_id) DO UPDATE SET subject=excluded.subject, expires_at=excluded.expires_at, revoked_at=NULL`;
      yield* sql`DELETE FROM owner_pairing WHERE digest=${yield* hash(code)}`;
    },
    sql.withTransaction,
    protect,
  );
  const unpair = Effect.fn("CodeAgentReview.unpair")(
    function* (s: AuthenticatedSession) {
      const now = yield* Clock.currentTimeMillis;
      yield* requireOwner(s, now);
      yield* sql`UPDATE owner_session_grant SET revoked_at=${now} WHERE session_id=${s.sessionId}`;
      yield* sql`DELETE FROM owner_pairing WHERE issuer=${s.sessionId}`;
    },
    sql.withTransaction,
    protect,
  );
  const read = Effect.fn("CodeAgentReview.read")(
    function* (s: AuthenticatedSession) {
      if (!(yield* active(s, yield* Clock.currentTimeMillis))) return { paired: false } as const;
      const rows = yield* sql<RevisionRow>`${revisions} ORDER BY r.revision DESC LIMIT 21`;
      const [current, ...previous] = rows.map(toRevision);
      if (!current)
        return yield* failure("storage-unavailable", "The review artifact is unavailable.");
      return { paired: true, current, previous } satisfies CodeAgentReview;
    },
    sql.withTransaction,
    protect,
  );
  const current = Effect.fnUntraced(function* (input: { revision: number; bodyHash: string }) {
    const [row] = yield* sql<RevisionRow>`${revisions} ORDER BY r.revision DESC LIMIT 1`;
    if (!row || row.revision !== input.revision || row.bodyHash !== input.bodyHash)
      return yield* stale();
    return toRevision(row);
  });
  const replay = Effect.fnUntraced(function* (id: string, digest: string) {
    const [row] = yield* sql<{
      digest: string;
      revision: number;
    }>`SELECT digest, revision FROM review_command WHERE command_id=${id}`;
    if (row && row.digest !== digest)
      return yield* failure(
        "command-conflict",
        "The command ID was already used for another request.",
      );
    return row?.revision;
  });
  const record = (id: string, digest: string, revision: number) =>
    sql`INSERT INTO review_command(command_id,digest,revision) VALUES(${id},${digest},${revision})`;
  const revise = Effect.fn("CodeAgentReview.revise")(
    function* (s: AuthenticatedSession, input: CodeAgentReviseInput) {
      const now = yield* Clock.currentTimeMillis;
      yield* requireOwner(s, now);
      const digest = yield* hash(
        encodeKey(["revise", s.subject, s.sessionId, input.revision, input.bodyHash, input.body]),
      );
      const prior = yield* replay(input.commandId, digest);
      if (prior !== undefined) return prior;
      const ref = yield* current(input);
      const revision = ref.revision + 1;
      yield* sql`INSERT INTO artifact_revision(revision, body_hash, body, expires_at)
      VALUES(${revision},${yield* hash(input.body)},${input.body},${now + 7 * DAY})`;
      yield* record(input.commandId, digest, revision);
      return revision;
    },
    sql.withTransaction,
    protect,
  );
  const decide = Effect.fn("CodeAgentReview.decide")(
    function* (s: AuthenticatedSession, input: CodeAgentDecideInput) {
      const now = yield* Clock.currentTimeMillis;
      yield* requireOwner(s, now);
      const digest = yield* hash(
        encodeKey([
          "decide",
          s.subject,
          s.sessionId,
          input.revision,
          input.bodyHash,
          input.decision,
          input.note,
        ]),
      );
      const prior = yield* replay(input.commandId, digest);
      if (prior !== undefined) {
        const [row] = yield* sql<RevisionRow>`${revisions} WHERE r.revision=${prior}`;
        const receipt = row && toRevision(row).receipt;
        if (receipt) return receipt;
        return yield* failure("storage-unavailable", "The decision receipt is unavailable.");
      }
      const rev = yield* current(input);
      if (rev.expiresAt <= now) return yield* stale();
      const receipt: CodeAgentReceipt = rev.receipt ?? {
        commandId: input.commandId,
        revision: rev.revision,
        bodyHash: rev.bodyHash,
        decision: input.decision,
        note: input.note,
        decidedAt: now,
      };
      if (receipt.decision !== input.decision || receipt.note !== input.note) {
        return yield* failure("already-decided", "This revision already has a different decision.");
      }
      if (!rev.receipt)
        yield* sql`INSERT INTO approval_decision(revision, command_id, decision, note, decided_at, subject, session_id)
      VALUES(${rev.revision},${input.commandId},${input.decision},${input.note},${now},${s.subject},${s.sessionId})`;
      yield* record(input.commandId, digest, rev.revision);
      return receipt;
    },
    sql.withTransaction,
    protect,
  );
  const authorize = Effect.fn("CodeAgentReview.authorize")(function* (
    session: AuthenticatedSession,
  ) {
    yield* requireOwner(session, yield* Clock.currentTimeMillis);
  }, protect);
  return { bootstrap, invite, claim, unpair, read, revise, decide, authorize };
});

export class Review extends Context.Service<Review, Effect.Success<typeof make>>()(
  "t3/codeagent/Review",
) {}
export const layer = Layer.effect(Review, make);
