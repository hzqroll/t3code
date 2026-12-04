import {
  CodeAgentCandidate,
  CodeAgentDeploymentObservation,
  type CodeAgentDeploymentQuery,
  type CodeAgentDeploymentReport,
  CodeAgentDeploymentService,
  CodeAgentDeploymentVersion,
  type CodeAgentDeploymentWrite,
  CodeAgentRequestError,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";
import { Database } from "./Database.ts";
import { capture } from "./DeliveryTarget.ts";
import { approvedFullBrief } from "./GovernanceBaseline.ts";
import { Review } from "./Review.ts";

const unavailable = (message: string) =>
  new CodeAgentRequestError({ reason: "stage-unavailable", message });
const isRequestError = Schema.is(CodeAgentRequestError);
const protect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((error) =>
      isRequestError(error) ? error : unavailable("The deployment records could not be verified."),
    ),
  );
const Bound = Schema.Struct({
  service: CodeAgentDeploymentService,
  candidate: CodeAgentCandidate,
  repository: Schema.NullOr(Schema.String),
});
type Bound = typeof Bound.Type;
const sameVersion = Schema.toEquivalence(Schema.NullOr(CodeAgentDeploymentVersion));
const encodeBound = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Bound)));
const encodeObserved = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(CodeAgentDeploymentObservation)),
);
const encodePlanIdentity = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Int, Schema.Int, Schema.String])),
);
const encodeVersions = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Tuple([Schema.String, Schema.NullOr(CodeAgentDeploymentVersion)])),
  ),
);
const decodeBound = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Bound)));
const decodeCandidate = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ outcome: Schema.Literal("candidate"), candidate: CodeAgentCandidate }),
  ),
);
const decodeSeen = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(CodeAgentDeploymentObservation)),
);
const decodeVersion = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeAgentDeploymentVersion));
interface Plan {
  revision: number;
  fingerprint: string;
  bindings: string;
}
interface Round {
  round_id: string;
  start_json: string;
  end_json: string | null;
  fingerprint: string;
}

function allowedUrl(value: string, allowlist: ReadonlySet<string>) {
  const url = URL.parse(value);
  return (
    !!url &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !url.search &&
    ((url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)) ||
      (url.protocol === "https:" && allowlist.has(url.href)))
  );
}

const make = Effect.gen(function* () {
  const db = yield* Database;
  const owner = yield* Review;
  const vcs = yield* VcsProcess;
  const digest = yield* Digest.Digest;
  const http = yield* HttpClient.HttpClient;
  const allowed = new Set(
    (yield* Config.String("T3_CODEAGENT_DEPLOYMENT_PROBES").pipe(
      Config.withDefault(""),
      Effect.orDie,
    ))
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  yield* db`CREATE TABLE IF NOT EXISTS deployment_plan(request_id TEXT NOT NULL, route_version INTEGER NOT NULL,
    revision INTEGER NOT NULL, fingerprint TEXT NOT NULL,bindings TEXT NOT NULL,owner TEXT NOT NULL,session TEXT NOT NULL,
    PRIMARY KEY(request_id,route_version,revision))`;
  yield* db`CREATE TABLE IF NOT EXISTS deployment_round(request_id TEXT NOT NULL,route_version INTEGER NOT NULL,
    round_id TEXT NOT NULL,fingerprint TEXT NOT NULL,start_json TEXT NOT NULL,end_json TEXT,PRIMARY KEY(request_id,route_version,round_id))`;
  const latest = (
    id: string,
    version: number,
  ) => db<Plan>`SELECT revision,fingerprint,bindings FROM deployment_plan
    WHERE request_id=${id} AND route_version=${version} ORDER BY revision DESC LIMIT 1`;
  const bind = Effect.fnUntraced(function* (
    id: string,
    routeVersion: number,
    services: ReadonlyArray<CodeAgentDeploymentService>,
  ) {
    const [main] = yield* db<{
      route: string;
    }>`SELECT route FROM development_route WHERE request_id=${id} AND version=${routeVersion}
      AND version=(SELECT MAX(version) FROM development_route WHERE request_id=${id})`;
    if (!main) return yield* unavailable("The selected route has changed.");
    if (main.route === "full") yield* approvedFullBrief(db, id, routeVersion);
    const bound: Bound[] = [];
    for (const service of services) {
      if (service.versionUrl && !allowedUrl(service.versionUrl, allowed))
        return yield* unavailable(
          "The version endpoint must be an approved HTTPS URL or a loopback test endpoint.",
        );
      const [row] = yield* db<{ result: string }>`SELECT a.result FROM development_attempt a
        JOIN development_request peer ON peer.id=a.request_id JOIN development_request req ON req.project_id=peer.project_id
        WHERE req.id=${id} AND a.request_id=${service.candidateRequestId} AND a.kind='author' AND a.result IS NOT NULL
        AND a.route_version=${service.candidateRouteVersion} AND a.route_version=(SELECT MAX(version) FROM development_route WHERE request_id=a.request_id)`;
      if (!row)
        return yield* unavailable(
          "The service has no current author candidate in this project: " + service.name,
        );
      const { candidate } = yield* decodeCandidate(row.result);
      const repository = yield* capture(
        db,
        vcs,
        service.candidateRequestId,
        service.candidateRouteVersion,
        candidate,
      );
      bound.push({ service, candidate, repository });
    }
    if (
      !services.some(
        (service) =>
          service.candidateRequestId === id && service.candidateRouteVersion === routeVersion,
      )
    )
      return yield* unavailable("The plan must include the main request candidate.");
    const unique = new Set(bound.map((item) => item.candidate.repositoryId));
    if (unique.size > 1 && main.route !== "full")
      return yield* unavailable("Multi-repository deployments require the approved full route.");
    if (new Set(services.map((service) => service.name)).size !== services.length)
      return yield* unavailable("Each service must have a unique name.");
    for (const item of bound) {
      if (
        bound.some(
          (other) =>
            other.candidate.repositoryId === item.candidate.repositoryId &&
            other.candidate.sha !== item.candidate.sha,
        )
      )
        return yield* unavailable("The plan contains conflicting revisions of one repository.");
    }
    return bound;
  });
  const current = Effect.fn("Deployment.current")(function* (id: string, version: number) {
    const [plan] = yield* latest(id, version);
    if (!plan) return null;
    const initial = yield* decodeBound(plan.bindings);
    const fresh = yield* bind(
      id,
      version,
      initial.map((item) => item.service),
    );
    if (encodeBound(fresh) !== plan.bindings)
      return yield* unavailable(
        "A deployment candidate or destination has changed. Freeze the new plan.",
      );
    const candidates = Array.from(
      new Map(
        fresh.map(({ candidate, repository }) => [
          candidate.repositoryId,
          { candidate, repository },
        ]),
      ).values(),
    );
    return { fingerprint: plan.fingerprint, candidates };
  }, protect);
  const read = Effect.fn("Deployment.read")(function* (
    s: AuthenticatedSession,
    input: CodeAgentDeploymentQuery,
  ) {
    yield* owner.authorize(s);
    const [plan] = yield* latest(input.requestId, input.routeVersion);
    if (!plan)
      return {
        ...input,
        revision: 0,
        fingerprint: null,
        services: [],
        round: null,
      } satisfies CodeAgentDeploymentReport;
    const [last] =
      yield* db<Round>`SELECT * FROM deployment_round WHERE request_id=${input.requestId}
      AND route_version=${input.routeVersion} AND fingerprint=${plan.fingerprint} ORDER BY rowid DESC LIMIT 1`;
    const round = last
      ? {
          id: last.round_id,
          start: yield* decodeSeen(last.start_json),
          end: last.end_json ? yield* decodeSeen(last.end_json) : null,
        }
      : null;
    return {
      ...input,
      revision: plan.revision,
      fingerprint: plan.fingerprint,
      services: (yield* decodeBound(plan.bindings)).map((item) => item.service),
      round,
    };
  }, protect);
  const write = Effect.fn("Deployment.write")(function* (
    s: AuthenticatedSession,
    input: CodeAgentDeploymentWrite,
  ) {
    yield* owner.authorize(s);
    const bound = yield* bind(input.requestId, input.routeVersion, input.services);
    const bindings = encodeBound(bound);
    yield* db.withTransaction(
      Effect.gen(function* () {
        const [prior] = yield* latest(input.requestId, input.routeVersion);
        if (prior?.bindings === bindings && prior.revision === input.expectedRevision + 1) return;
        if ((prior?.revision ?? 0) !== input.expectedRevision)
          return yield* unavailable("The deployment plan was revised.");
        const revision = input.expectedRevision + 1;
        const fingerprint = Hex.encode(
          yield* digest.digest(
            Digest.sha256,
            new TextEncoder().encode(
              encodePlanIdentity([input.requestId, input.routeVersion, revision, bindings]),
            ),
          ),
        );
        yield* db`INSERT INTO deployment_plan VALUES(${input.requestId},${input.routeVersion},${revision},${fingerprint},${bindings},${s.subject},${s.sessionId})`;
      }),
    );
    return yield* read(s, { requestId: input.requestId, routeVersion: input.routeVersion });
  }, protect);
  const sample = Effect.fnUntraced(function* (bound: Bound) {
    const { service, candidate } = bound;
    const observed =
      service.versionUrl && allowedUrl(service.versionUrl, allowed)
        ? yield* Effect.gen(function* () {
            const response = yield* http.get(service.versionUrl!);
            if (response.status !== 200) return null;
            const body = yield* collectUint8StreamText({ stream: response.stream, maxBytes: 8192 });
            return body.truncated || body.invalidUtf8 ? null : yield* decodeVersion(body.text);
          }).pipe(
            Effect.provideService(FetchHttpClient.RequestInit, {
              redirect: "error",
              credentials: "omit",
              cache: "no-store",
            }),
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => null),
          )
        : null;
    return {
      name: service.name,
      repositoryId: candidate.repositoryId,
      candidateSha: candidate.sha,
      observed,
      checkedAt: yield* Clock.currentTimeMillis,
      problem: !service.versionUrl
        ? "awaiting-deployment"
        : !observed
          ? "unreadable-version"
          : observed.sha !== candidate.sha
            ? "wrong-runtime-version"
            : null,
    } satisfies CodeAgentDeploymentObservation;
  });
  const begin = Effect.fn("Deployment.begin")(function* (
    id: string,
    version: number,
    roundId: string,
  ) {
    const [plan] = yield* latest(id, version);
    if (!plan) return;
    const [prior] =
      yield* db<Round>`SELECT * FROM deployment_round WHERE request_id=${id} AND route_version=${version} AND round_id=${roundId}`;
    if (prior) return;
    const start = yield* Effect.forEach(yield* decodeBound(plan.bindings), sample, {
      concurrency: 4,
    });
    yield* db`INSERT OR IGNORE INTO deployment_round VALUES(${id},${version},${roundId},${plan.fingerprint},${encodeObserved(start)},NULL)`;
  }, protect);
  const finish = Effect.fn("Deployment.finish")(function* (
    id: string,
    version: number,
    roundId: string,
  ) {
    const [round] =
      yield* db<Round>`SELECT * FROM deployment_round WHERE request_id=${id} AND route_version=${version} AND round_id=${roundId}`;
    if (!round || round.end_json !== null) return;
    const [plan] = yield* latest(id, version);
    if (!plan || plan.fingerprint !== round.fingerprint) return;
    const start = yield* decodeSeen(round.start_json);
    const end = yield* Effect.forEach(yield* decodeBound(plan.bindings), sample, {
      concurrency: 4,
    });
    const observed = end.map((item, index) => ({
      ...item,
      problem:
        item.problem ??
        start[index]?.problem ??
        (sameVersion(start[index]?.observed ?? null, item.observed)
          ? null
          : "deployment-changed-during-round"),
    }));
    yield* db`UPDATE deployment_round SET end_json=${encodeObserved(observed)} WHERE request_id=${id} AND route_version=${version}
      AND round_id=${roundId} AND fingerprint=${plan.fingerprint} AND end_json IS NULL`;
  }, protect);
  const closedRound = Effect.fn("Deployment.closedRound")(function* (
    id: string,
    version: number,
    roundId: string,
  ) {
    const [plan] = yield* latest(id, version);
    if (!plan) return { valid: true, blockers: [], versionFingerprint: null };
    const [round] =
      yield* db<Round>`SELECT * FROM deployment_round WHERE request_id=${id} AND route_version=${version} AND round_id=${roundId}`;
    if (!round || round.fingerprint !== plan.fingerprint || !round.end_json)
      return { valid: false, blockers: ["deployment-window-missing"], versionFingerprint: null };
    const end = yield* decodeSeen(round.end_json);
    const blockers = end.flatMap((item) => (item.problem ? [item.name + ":" + item.problem] : []));
    const versions = end
      .map((item) => [item.name, item.observed] as const)
      .sort(([a], [b]) => String(a).localeCompare(String(b)));
    const versionFingerprint = blockers.length
      ? null
      : Hex.encode(
          yield* digest.digest(Digest.sha256, new TextEncoder().encode(encodeVersions(versions))),
        );
    return { valid: !blockers.length, blockers, versionFingerprint };
  }, protect);
  return { current, read, write, begin, finish, closedRound };
});
export class Deployment extends Context.Service<Deployment, Effect.Success<typeof make>>()(
  "t3/codeagent/Deployment",
) {}
export const layer = Layer.effect(Deployment, make);
