import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";

import { Database } from "./Database.ts";
import { RoleProfiles } from "./RoleProfiles.ts";
import { StageDispatch, StageError } from "./StageDispatch.ts";
import { Review } from "./Review.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";

const Page = Schema.Struct({ url: Schema.String });
const Snapshot = Schema.Struct({
  url: Schema.String,
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/png"),
    width: Schema.Int,
    height: Schema.Int,
    data: Schema.String,
  }),
});
const decodePage = Schema.decodeUnknownOption(Page);
const decodeSnapshot = Schema.decodeUnknownOption(Snapshot);
const fail = () =>
  new StageError({ message: "The browser receipt or its image could not be verified." });
const make = Effect.gen(function* () {
  const sql = yield* Database,
    stages = yield* StageDispatch,
    roles = yield* RoleProfiles,
    review = yield* Review;
  const random = yield* SecureRandom.SecureRandom,
    digest = yield* Digest.Digest;
  const boot = Hex.encode(yield* random.randomBytes(16));
  const hash = (png: Uint8Array) => digest.digest(Digest.sha256, png).pipe(Effect.map(Hex.encode));
  const inputFor = Effect.fn("CodeAgentEvidence.inputFor")(function* (
    ctx: { threadId: string; connectionId: string; tabId?: string | undefined },
    operation: string,
    input: unknown,
  ) {
    const attempt = yield* stages.byThread(ctx.threadId);
    const profile = (yield* roles.list()).find(
      (p) => p.instanceId === attempt.instanceId && p.role === "reviewer",
    );
    const url = profile?.testUrl;
    if (attempt.role !== "reviewer" || !attempt.hostRunId || !url) return yield* fail();
    const args = typeof input === "object" && input !== null ? input : {};
    if (operation === "open") {
      if (!("url" in args) || args.url !== url) return yield* fail();
      return { ...args, profileId: INCOGNITO_BROWSER_PROFILE_ID };
    }
    if (!ctx.tabId || (operation !== "click" && operation !== "snapshot")) return yield* fail();
    const [target] = yield* sql`SELECT 1 FROM browser_target WHERE attempt_id=${attempt.attemptId}
      AND tab_id=${ctx.tabId} AND url=${url} AND connection=${boot + ":" + ctx.connectionId}`;
    if (!target) return yield* fail();
    return {
      ...args,
      expectedPageUrl: url,
      ...(operation === "snapshot" ? { pixelsRequired: true } : {}),
    };
  });
  const capture = Effect.fn("CodeAgentEvidence.capture")(function* (
    ctx: { threadId: string; requestId: string; connectionId: string; tabId?: string | undefined },
    operation: string,
    result: unknown,
  ) {
    const attempt = yield* stages.byThread(ctx.threadId);
    if (attempt.role !== "reviewer" || !attempt.hostRunId) return yield* fail();
    const profile = (yield* roles.list()).find(
      (p) => p.role === "reviewer" && p.instanceId === attempt.instanceId,
    );
    const url = profile?.testUrl;
    if (!url || !ctx.tabId) return yield* fail();
    const connection = boot + ":" + ctx.connectionId,
      tab = ctx.tabId,
      id = attempt.attemptId;
    if (operation === "open") {
      const page = decodePage(result);
      if (page._tag === "None" || page.value.url !== url) return yield* fail();
      yield* sql`INSERT INTO browser_target VALUES(${id},${tab},${url},${connection}) ON CONFLICT(attempt_id)
        DO UPDATE SET tab_id=excluded.tab_id,url=excluded.url,connection=excluded.connection`;
      return;
    }
    const target =
      yield* sql`SELECT 1 FROM browser_target WHERE attempt_id=${id} AND tab_id=${tab} AND url=${url} AND connection=${connection}`;
    if (!target.length) return yield* fail();
    const now = yield* Clock.currentTimeMillis;
    if (operation === "click") {
      yield* sql`INSERT OR IGNORE INTO browser_action(receipt,attempt_id,tab_id,url,connection,clicked_at)
        VALUES(${boot + ":" + ctx.requestId},${id},${tab},${url},${connection},${now})`;
      return;
    }
    if (operation !== "snapshot") return;
    const [action] = yield* sql<{
      receipt: string;
    }>`SELECT receipt FROM browser_action WHERE attempt_id=${id} AND tab_id=${tab} AND connection=${connection} ORDER BY rowid DESC LIMIT 1`;
    // A snapshot taken to locate the button is useful to the reviewer and precedes its first action.
    if (!action) return;
    const decoded = decodeSnapshot(result);
    if (decoded._tag === "None" || decoded.value.url !== url) return yield* fail();
    const { width, height, data } = decoded.value.screenshot;
    if (width < 1 || height < 1 || width > 8192 || height > 8192 || data.length > 2_800_000)
      return yield* fail();
    const image = Base64.decode(data);
    if (Result.isFailure(image)) return yield* fail();
    const bytes = image.success;
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (
      bytes.length < 33 ||
      header.getUint32(0) !== 0x89504e47 ||
      header.getUint32(4) !== 0x0d0a1a0a ||
      header.getUint32(12) !== 0x49484452 ||
      header.getUint32(16) !== width ||
      header.getUint32(20) !== height
    )
      return yield* fail();
    const sha = yield* hash(bytes);
    yield* sql`INSERT OR IGNORE INTO browser_evidence(receipt,captured_at,sha256,width,height,png)
      VALUES(${action.receipt},${now},${sha},${width},${height},${bytes})`;
  }, sql.withTransaction);
  const read = Effect.fn("CodeAgentEvidence.read")(function* (
    session: AuthenticatedSession,
    attemptId: string,
    receipt: string,
  ) {
    yield* review.authorize(session);
    const [row] = yield* sql<{
      png: Uint8Array;
      sha256: string;
    }>`SELECT e.png,e.sha256 FROM browser_evidence e JOIN browser_action a USING(receipt) WHERE a.attempt_id=${attemptId} AND e.receipt=${receipt}`;
    if (!row || (yield* hash(row.png)) !== row.sha256) return yield* fail();
    return { data: Base64.encode(row.png), sha256: row.sha256 };
  }, sql.withTransaction);
  const list = sql<{
    attemptId: string;
    receipt: string;
    sha256: string;
    url: string;
    clickedAt: number;
    capturedAt: number;
    width: number;
    height: number;
  }>`SELECT a.attempt_id AS attemptId,a.receipt,e.sha256,a.url,a.clicked_at AS clickedAt,e.captured_at AS capturedAt,e.width,e.height
    FROM browser_evidence e JOIN browser_action a USING(receipt) ORDER BY e.captured_at DESC LIMIT 100`;
  return { inputFor, capture, read, list };
});
export class Evidence extends Context.Service<Evidence, Effect.Success<typeof make>>()(
  "t3/codeagent/Evidence",
) {}
export const layer = Layer.effect(Evidence, make);
