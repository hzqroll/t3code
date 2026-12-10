import * as DependencyScope from "./DependencyScope.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";
import { approvedFullBrief, captureAssetSnapshot } from "./GovernanceBaseline.ts";
import {
  CodeAgentAuthorResult,
  CodeAgentCandidate,
  CodeAgentRecommendation,
  CodeAgentRouteReviewResult,
  CodeAgentKnowledgeCitation,
  type CodeAgentKnowledgeCommand,
  type CodeAgentCaptureCommand,
  type CodeAgentCaptureListQuery,
  type CodeAgentPendingKnowledgeQuery,
  type CodeAgentChatCapture,
  type CodeAgentChatSource,
  type CodeAgentChatReceiptQuery,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  type CodeAgentDependencyPreviewInput,
  CodeAgentRequestError,
  CommandId,
  ProjectId,
  type CodeAgentDevelopmentCommand,
  type CodeAgentDevelopmentState,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { WorkflowInputError, Workflows } from "../workflows/Workflows.ts";
import { Database } from "./Database.ts";
import { DevelopmentGit, DevelopmentRepositorySnapshot } from "./DevelopmentGit.ts";
import { Review } from "./Review.ts";
import { RoleProfiles } from "./RoleProfiles.ts";
import { StageDispatch, StageError } from "./StageDispatch.ts";
import {
  captureKnowledgeContext,
  knowledgeBrief,
  readKnowledgeContext,
  recordKnowledgeCitations,
} from "./KnowledgeContext.ts";
import * as ChatCapture from "./KnowledgeChat.ts";
import * as Capture from "./KnowledgeCapture.ts";
import * as Vault from "./KnowledgeVault.ts";
import { DEVELOPMENT_AUTHOR_PREFIX, DEVELOPMENT_THREAD_PREFIX } from "./roleIsolation.ts";

export const DEVELOPMENT_WORKFLOW = "codeagent-development";
export const DEVELOPMENT_VERSION = 1;
export const KNOWLEDGE_VAULT_SYNC_INTERVAL = Duration.seconds(30);
export const DevelopmentKind = Schema.Literals(["plan", "author"]);
type Kind = typeof DevelopmentKind.Type;
type Project = { id: string; name: string };
type Repo = Omit<DevelopmentRepositorySnapshot, "baseSha"> & { name: string; projectId: string };
type Request = { id: string; projectId: string; requirement: string };
type Route = {
  version: number;
  route: "simple" | "full";
  repositoryId: string | null;
  note: string;
  decidedAt: number;
};
type Attempt = {
  id: string;
  requestId: string;
  kind: Kind;
  routeVersion: number;
  profileId: string;
  instanceId: string;
  model: string;
  policyId: string;
  repositorySnapshot: string | null;
  result: string | null;
  hostRunId: string | null;
  threadId: string | null;
};
type ResultValue = typeof CodeAgentRecommendation.Type | typeof CodeAgentAuthorResult.Type;
const AuthorOutcome = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("candidate"), candidate: CodeAgentCandidate }),
  Schema.Struct({ outcome: Schema.Literal("upgrade"), reason: Schema.String }),
]);
const fromJson = <S extends Schema.Codec<unknown, Schema.Json>>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
const toJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const failed = (message: string) => new StageError({ message });
const isRequestError = Schema.is(CodeAgentRequestError);
const isStageError = Schema.is(StageError);
const isWorkflowInputError = Schema.is(WorkflowInputError);

const make = Effect.gen(function* () {
  const db = yield* Database;
  const host = yield* SqlClient.SqlClient;
  const roles = yield* RoleProfiles;
  const review = yield* Review;
  const stages = yield* StageDispatch;
  const knowledgeAccess = yield* Semaphore.make(1);
  const lastReadSync = new Map<string, number>();
  const git = yield* DevelopmentGit;
  const dependencyScope = yield* DependencyScope.make(db, yield* VcsProcess, git);
  const projects = yield* ProjectService;
  const random = yield* SecureRandom.SecureRandom;
  const newId = random.randomBytes(16).pipe(Effect.map(Hex.encode));
  const allProjects = db<Project>`SELECT id,name FROM development_project ORDER BY rowid`;
  const allRepos = db<Repo>`SELECT id, project_id AS projectId, name, version, folder, base_branch AS baseBranch FROM development_repository`;
  const allRequests = db<Request>`SELECT id,project_id AS projectId,requirement FROM development_request`;
  const allRoutes = db<
    Route & { requestId: string }
  >`SELECT request_id AS requestId, version,route,repository_id AS repositoryId,note,decided_at AS decidedAt FROM development_route`;
  const allAttempts = db<Attempt>`SELECT id,request_id AS requestId,kind,route_version AS routeVersion,profile_id AS profileId,
    instance_id AS instanceId,model,policy_id AS policyId,repository_snapshot AS repositorySnapshot,result,host_run_id AS hostRunId,thread_id AS threadId
    FROM development_attempt`;
  const requireProject = Effect.fn("Development.requireProject")(function* (id: string) {
    if (!(yield* db`SELECT 1 FROM development_project WHERE id=${id}`).length)
      return yield* failed("This project is unavailable.");
  });
  const request = Effect.fn("Development.request")(function* (id: string) {
    const [row] = yield* db<Request>`${allRequests} WHERE id=${id}`;
    return row ?? (yield* failed("This requirement is unavailable."));
  });
  const routeFor = (id: string) =>
    db<Route>`${allRoutes} WHERE request_id=${id} ORDER BY version DESC LIMIT 1`;
  const getAttempt = Effect.fn("Development.attempt")(function* (id: string) {
    const [row] = yield* db<Attempt>`${allAttempts} WHERE id=${id}`;
    return row ?? (yield* failed("This task is unavailable."));
  });
  const checkRepo = (repo: Repo) => git.inspect(repo.folder, repo.baseBranch);
  const hostStatus = Effect.fnUntraced(function* (runId: string | null) {
    if (runId === null) return { status: "queued", detail: null };
    const [row] = yield* host<{
      status: string;
      detail: string | null;
    }>`SELECT status,detail FROM workflow_runs WHERE run_id=${runId}`;
    return row ?? { status: "unavailable", detail: null };
  });

  const guard = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((error) =>
        isRequestError(error)
          ? error
          : new CodeAgentRequestError({
              reason: "stage-unavailable",
              message: isStageError(error)
                ? error.message
                : isWorkflowInputError(error)
                  ? error.problem
                  : "The development task could not be saved or opened.",
            }),
      ),
    );
  const previewDependency = Effect.fn("Development.previewDependency")(function* (
    session: AuthenticatedSession,
    input: CodeAgentDependencyPreviewInput,
  ) {
    yield* review.authorize(session);
    return (yield* dependencyScope(input, input.expectedVersion)).preview;
  }, guard);
  const knowledgeProjects = Effect.fn("CodeAgentDevelopment.knowledgeProjects")(
    () => allProjects,
    guard,
  );
  const publishedKnowledge = Effect.fn("CodeAgentDevelopment.publishedKnowledge")(function* (
    projectId: string,
  ) {
    const { rootPath, status, available } = yield* db.withTransaction(
      Vault.getKnowledgeVault(db, projectId),
    );
    return { rootPath, status, available };
  }, guard);
  const readKnowledge = Effect.fn("CodeAgentDevelopment.readKnowledge")(
    function* (session: AuthenticatedSession, projectId: string) {
      yield* review.authorize(session);
      yield* requireProject(projectId);
      const now = yield* Clock.currentTimeMillis;
      const lastRead = lastReadSync.get(projectId);
      if (lastRead !== undefined) {
        const cached = yield* Vault.getKnowledgeVault(db, projectId);
        const lastSync = Math.max(lastRead, cached.lastSyncedAt ?? 0);
        if (now - lastSync < Duration.toMillis(KNOWLEDGE_VAULT_SYNC_INTERVAL)) return cached;
      }
      const state = yield* Vault.syncKnowledgeVault(db, projectId);
      lastReadSync.set(projectId, now);
      return state;
    },
    knowledgeAccess.withPermit,
    guard,
  );
  const writeKnowledge = Effect.fn("CodeAgentDevelopment.writeKnowledge")(
    function* (session: AuthenticatedSession, input: CodeAgentKnowledgeCommand) {
      yield* review.authorize(session);
      yield* requireProject(input.projectId);
      const payload = yield* toJson([session.subject, session.sessionId, input]);
      const [previous] = yield* db<{
        payload: string;
      }>`SELECT payload FROM knowledge_command WHERE id=${input.commandId}`;
      if (previous) {
        if (previous.payload !== payload)
          return yield* failed("This command was already used with different input.");
        return yield* Vault.getKnowledgeVault(db, input.projectId);
      }
      const record = db`INSERT INTO knowledge_command VALUES(${input.commandId},${payload})`;
      if (input.action === "configure") {
        yield* db.withTransaction(
          Vault.setKnowledgeVaultPath(db, input, session.sessionId).pipe(Effect.andThen(record)),
        );
        return yield* Vault.syncKnowledgeVault(db, input.projectId);
      }
      const state = yield* input.action === "decide-revision"
        ? Vault.decideKnowledgeRevision(db, input, session.sessionId)
        : input.action === "bind-project"
          ? Vault.bindKnowledgeProject(db, input, session.sessionId)
          : Vault.syncKnowledgeVault(db, input.projectId);
      yield* record;
      return state;
    },
    knowledgeAccess.withPermit,
    guard,
  );

  const captureList = Effect.fn("Development.captureList")(function* (
    session: AuthenticatedSession,
    input: CodeAgentCaptureListQuery,
  ) {
    yield* review.authorize(session);
    return yield* Capture.listCaptureDrafts(db, input);
  }, guard);
  const captureProposals = Effect.fn("Development.captureProposals")(function* (
    session: AuthenticatedSession,
    input: CodeAgentPendingKnowledgeQuery,
  ) {
    yield* review.authorize(session);
    return yield* Capture.listPendingKnowledgeProposals(db, input);
  }, guard);
  const captureGet = Effect.fn("Development.captureGet")(function* (
    session: AuthenticatedSession,
    input: { projectId: string; draftId: string },
  ) {
    yield* review.authorize(session);
    return yield* Capture.getCaptureDraft(db, input.projectId, input.draftId);
  }, guard);
  const captureReceipt = Effect.fn("Development.captureReceipt")(function* (
    session: AuthenticatedSession,
    input: { projectId: string; commandId: CommandId },
  ) {
    yield* review.authorize(session);
    return yield* Capture.readCaptureCommand(
      db,
      input.projectId,
      session.sessionId,
      input.commandId,
    );
  }, guard);
  const captureWrite = Effect.fn("Development.captureWrite")(
    function* (session: AuthenticatedSession, command: CodeAgentCaptureCommand) {
      yield* review.authorize(session);
      yield* requireProject(command.projectId);
      return yield* Capture.writeCaptureDraft(
        db,
        command.projectId,
        session.sessionId,
        command,
        (draft) =>
          draft.source.kind === "chat"
            ? ChatCapture.validateChatOrigin(db, host, command.projectId, command.draftId)
            : Effect.void,
      );
    },
    knowledgeAccess.withPermit,
    guard,
  );
  const chatReceipts = Effect.fn("Development.chatReceipts")(function* (
    session: AuthenticatedSession,
    input: CodeAgentChatReceiptQuery,
  ) {
    const canReadPublished = session.scopes.includes(AuthFilesystemReadScope);
    const canReadDrafts =
      session.scopes.includes(AuthOrchestrationOperateScope) &&
      (yield* review.authorize(session).pipe(
        Effect.as(true),
        Effect.catchIf(
          (e) => e.reason === "owner-required",
          () => Effect.succeed(false),
        ),
      ));
    if (!canReadDrafts && !canReadPublished) return [];
    return yield* ChatCapture.readChatReceipts(db, host, input, {
      drafts: canReadDrafts,
      published: canReadPublished,
    });
  }, guard);
  const chatSource = Effect.fn("Development.chatSource")(function* (
    session: AuthenticatedSession,
    input: CodeAgentChatSource,
  ) {
    yield* review.authorize(session);
    return yield* ChatCapture.selectChatSource(db, host, input);
  }, guard);
  const chatShare = Effect.fn("Development.chatShare")(function* (
    session: AuthenticatedSession,
    input: CodeAgentChatCapture,
  ) {
    yield* review.authorize(session);
    yield* requireProject(input.projectId);
    return yield* ChatCapture.captureChatSelection(db, host, session.sessionId, input);
  }, guard);
  const chatExcerpt = Effect.fn("Development.chatExcerpt")(function* (
    session: AuthenticatedSession,
    input: { projectId: string; draftId: string },
  ) {
    yield* review.authorize(session);
    return yield* ChatCapture.readOwnChatExcerpt(
      db,
      host,
      session.sessionId,
      input.projectId,
      input.draftId,
    );
  }, guard);
  const captureVersion = Effect.fn("Development.captureVersion")(function* (
    projectId: string,
    proposalId: string,
  ) {
    yield* requireProject(projectId);
    return yield* Capture.readCaptureVersion(db, projectId, proposalId);
  }, guard);
  const captureSuggestion = Effect.fn("Development.captureSuggestion")(function* (
    projectId: string,
    attempt: Attempt,
    candidate: CodeAgentCandidate,
    index: number,
  ) {
    const suggestion = candidate.knowledgeSuggestions?.[index];
    if (!suggestion) return yield* failed("This candidate has no such knowledge suggestion.");
    const description = `Candidate ${candidate.sha} · suggestion ${index + 1}`;
    return yield* Capture.upsertCaptureDraft(
      db,
      projectId,
      {
        kind: "author",
        key: yield* toJson([
          attempt.requestId,
          attempt.routeVersion,
          candidate.repositoryId,
          candidate.sha,
          index,
        ]),
        summary: description,
        requestId: attempt.requestId,
        attemptId: attempt.id,
        suggestionIndex: index,
        commit: candidate.sha,
      },
      {
        ...suggestion.capture,
        title: suggestion.body.split("\n")[0]!.slice(0, 100),
        body: suggestion.body,
        source: description,
      },
    );
  });
  const captureAuthor = Effect.fn("Development.captureAuthor")(function* (
    session: AuthenticatedSession,
    input: { projectId: string; requestId: string; attemptId: string; suggestionIndex: number },
  ) {
    yield* review.authorize(session);
    const req = yield* request(input.requestId);
    const attempt = yield* getAttempt(input.attemptId);
    if (
      req.projectId !== input.projectId ||
      attempt.requestId !== req.id ||
      attempt.kind !== "author" ||
      !attempt.result
    )
      return yield* failed("This candidate is unavailable in this project.");
    const outcome = yield* fromJson(AuthorOutcome)(attempt.result);
    if (outcome.outcome !== "candidate")
      return yield* failed("This attempt has no committed candidate.");
    return yield* db.withTransaction(
      captureSuggestion(req.projectId, attempt, outcome.candidate, input.suggestionIndex),
    );
  }, guard);
  const knowledgeReceipt = Effect.fn("Development.knowledgeReceipt")(function* (
    id: string,
    threadId: string | null,
  ) {
    if (threadId === null) return {};
    const context = yield* readKnowledgeContext(db, id);
    if (!context) return {};
    const cited =
      context.citations === null
        ? []
        : yield* fromJson(Schema.Array(CodeAgentKnowledgeCitation))(context.citations);
    return {
      knowledge: {
        provided: context.entries.map(({ reference, contentHash, requiredCommit, verifiedIn }) => ({
          reference,
          contentHash,
          requiredCommit,
          verifiedIn,
        })),
        cited,
      },
    };
  });
  const read = Effect.fn("CodeAgentDevelopment.read")(function* (session: AuthenticatedSession) {
    yield* review.authorize(session);
    const [projectRows, repos, requests, routes, attempts, reviews, dependencyRows] =
      yield* db.withTransaction(
        Effect.all([
          allProjects,
          allRepos,
          allRequests,
          allRoutes,
          allAttempts,
          db<{
            id: string;
            requestId: string;
            routeVersion: number;
            profileId: string;
            model: string;
            hostRunId: string | null;
            threadId: string | null;
            result: string | null;
          }>`SELECT attempt_id AS id,request_id AS requestId,route_version AS routeVersion,
            profile_id AS profileId,model,host_run_id AS hostRunId,thread_id AS threadId,result FROM route_review_attempt ORDER BY rowid DESC`,
          db<{
            requestId: string;
            version: number;
            preview: string;
          }>`SELECT request_id AS requestId,route_version AS version,preview FROM development_dependency`,
        ]),
      );
    const scopes = yield* Effect.forEach(dependencyRows, (row) =>
      DependencyScope.decodePreview(row.preview).pipe(
        Effect.map((preview) => ({ requestId: row.requestId, version: row.version, preview })),
      ),
    );
    const profiles = yield* roles.list();
    const statuses = yield* Effect.forEach(attempts, (a) =>
      hostStatus(a.hostRunId).pipe(Effect.map((status) => ({ ...a, ...status }))),
    );
    const reviewerAttempts = yield* Effect.forEach(reviews, (row) =>
      Effect.gen(function* () {
        const state = yield* hostStatus(row.hostRunId);
        return {
          ...row,
          kind: "reviewer" as const,
          ...state,
          ...(row.result === null
            ? {}
            : { review: yield* fromJson(CodeAgentRouteReviewResult)(row.result) }),
          ...(yield* knowledgeReceipt(row.id, row.threadId)),
        };
      }),
    );
    const checked = yield* Effect.forEach(
      repos,
      (repo) =>
        checkRepo(repo).pipe(
          Effect.map(({ baseSha }) => ({ ...repo, baseSha, blocker: null })),
          Effect.catch((error) =>
            Effect.succeed({ ...repo, baseSha: null, blocker: error.message }),
          ),
        ),
      { concurrency: 4 },
    );
    const result: CodeAgentDevelopmentState = {
      profiles: profiles.filter((p) => p.role === "author").map(({ id, model }) => ({ id, model })),
      reviewerProfiles: profiles
        .filter((p) => p.role === "reviewer")
        .map(({ id, model }) => ({ id, model })),
      projects: yield* Effect.forEach(projectRows, (project) =>
        Effect.gen(function* () {
          return {
            ...project,
            repositories: checked.filter((r) => r.projectId === project.id),
            requests: yield* Effect.forEach(
              requests.filter((r) => r.projectId === project.id),
              (r) =>
                Effect.gen(function* () {
                  const tasks = statuses.filter((a) => a.requestId === r.id);
                  const recommendation = tasks.find((a) => a.kind === "plan")?.result;
                  return {
                    id: r.id,
                    requirement: r.requirement,
                    recommendation: recommendation
                      ? yield* fromJson(CodeAgentRecommendation)(recommendation)
                      : null,
                    decisions: routes
                      .filter((route) => route.requestId === r.id)
                      .sort((a, b) => b.version - a.version)
                      .map((route) => {
                        const dep = scopes.find(
                          (row) => row.requestId === r.id && row.version === route.version,
                        );
                        return dep ? { ...route, dependency: dep.preview } : route;
                      }),
                    attempts: [
                      ...(yield* Effect.forEach(
                        tasks,
                        ({
                          id,
                          kind,
                          routeVersion,
                          profileId,
                          model,
                          hostRunId,
                          threadId,
                          status,
                          detail,
                        }) =>
                          Effect.gen(function* () {
                            return {
                              id,
                              kind,
                              routeVersion,
                              profileId,
                              model,
                              hostRunId,
                              threadId,
                              status,
                              detail,
                              ...(yield* knowledgeReceipt(id, threadId)),
                            };
                          }),
                      )),
                      ...reviewerAttempts.filter((attempt) => attempt.requestId === r.id),
                    ],
                    outcomes: yield* Effect.forEach(
                      tasks.filter((task) => task.kind === "author" && task.result !== null),
                      (task) =>
                        fromJson(AuthorOutcome)(task.result).pipe(
                          Effect.map((value) => ({
                            routeVersion: task.routeVersion,
                            attemptId: task.id,
                            result: value,
                          })),
                        ),
                    ),
                  };
                }),
            ),
          };
        }),
      ),
    };
    return result;
  }, guard);

  const bind = Effect.fn("Development.bind")(function* (id: string, runId: string) {
    const row = yield* getAttempt(id);
    if (row.hostRunId !== null && row.hostRunId !== runId)
      return yield* failed("This task belongs to another workflow run.");
    yield* db`UPDATE development_attempt SET host_run_id=${runId} WHERE id=${id} AND host_run_id IS NULL`;
  }, db.withTransaction);
  const deliver = Effect.fn("Development.deliver")(function* (
    id: string,
    hostWorkflows: Workflows["Service"],
  ) {
    const attempt = yield* getAttempt(id);
    if (attempt.hostRunId) return;
    const { runId } = yield* hostWorkflows.start(
      DEVELOPMENT_WORKFLOW,
      { attemptId: id },
      {
        version: DEVELOPMENT_VERSION,
        idempotencyKey: id,
      },
    );
    yield* bind(id, runId);
  });
  const recover = Effect.fn("Development.recover")(function* (hostWorkflows: Workflows["Service"]) {
    const pending = yield* db<{
      id: string;
    }>`SELECT id FROM development_attempt WHERE host_run_id IS NULL`;
    yield* Effect.forEach(pending, ({ id }) => deliver(id, hostWorkflows).pipe(Effect.result), {
      discard: true,
    });
  });

  const reserve = Effect.fn("Development.reserve")(function* (
    s: AuthenticatedSession,
    command: Extract<CodeAgentDevelopmentCommand, { action: "plan" | "start-author" }>,
  ) {
    yield* review.authorize(s);
    const req = yield* request(command.requestId);
    const kind = command.action === "plan" ? "plan" : "author";
    const routeVersion = command.action === "plan" ? 0 : command.version;
    const existing = () =>
      db<Attempt>`${allAttempts} WHERE request_id=${req.id} AND kind=${kind} AND route_version=${routeVersion}`;
    const [prior] = yield* existing();
    if (prior) return prior.id;
    let profileId: string;
    let snapshot: DevelopmentRepositorySnapshot | null = null;
    if (command.action === "plan") {
      profileId = command.profileId;
    } else {
      const [choice] = yield* routeFor(req.id);
      if (!choice || choice.version !== routeVersion || !choice.repositoryId)
        return yield* failed(
          "Confirm the current route and select its repository before starting the author.",
        );
      if (choice.route === "full") yield* approvedFullBrief(db, req.id, routeVersion);
      const [repo] =
        yield* db<Repo>`${allRepos} WHERE id=${choice.repositoryId} AND project_id=${req.projectId}`;
      if (!repo) return yield* failed("The selected repository is unavailable.");
      const [selected] = yield* db<{
        preview: string;
      }>`SELECT preview FROM development_dependency WHERE request_id=${req.id} AND route_version=${routeVersion}`;
      if (selected) {
        const prev = yield* DependencyScope.decodePreview(selected.preview);
        const { folder, preview } = yield* dependencyScope(prev, routeVersion);
        if (preview.fingerprint !== prev.fingerprint)
          return yield* failed(
            "The dependency starting point or delivery target changed. Preview and confirm the route again.",
          );
        snapshot = {
          id: repo.id,
          version: repo.version,
          folder,
          baseBranch: preview.startBranch,
          baseSha: preview.startSha,
          dependency: DependencyScope.binding(preview),
        };
      } else {
        snapshot = {
          id: repo.id,
          version: repo.version,
          baseBranch: repo.baseBranch,
          ...(yield* checkRepo(repo)),
        };
      }
      const [plan] =
        yield* db<Attempt>`${allAttempts} WHERE request_id=${req.id} AND kind='plan' AND result IS NOT NULL`;
      if (!plan)
        return yield* failed("Wait for the route recommendation before starting the author.");
      profileId = plan.profileId;
      const profile = (yield* roles.list()).find((p) => p.id === profileId && p.role === "author");
      if (!profile?.useHostCodex)
        return yield* failed(
          "Coding needs an approved local Codex profile with native workspace permissions.",
        );
    }
    const p = yield* roles.resolve(profileId, "author");
    return yield* db.withTransaction(
      Effect.gen(function* () {
        yield* review.authorize(s);
        const [replayed] = yield* existing();
        if (replayed) return replayed.id;
        if (snapshot !== null) {
          const [current] = yield* routeFor(req.id);
          const [repo] = yield* db<Repo>`${allRepos} WHERE id=${snapshot.id}`;
          if (current?.version !== routeVersion || repo?.version !== snapshot.version)
            return yield* failed("The route or repository changed. Refresh and try again.");
        }
        const id = yield* newId;
        yield* db`INSERT INTO development_attempt(id,request_id,kind,route_version,profile_id,instance_id,model,policy_id,repository_snapshot)
        VALUES(${id},${req.id},${kind},${routeVersion},${p.id},${p.instanceId},${p.model},${p.policyId},${snapshot === null ? null : yield* toJson(snapshot)})`;
        return id;
      }),
    );
  });
  const save = Effect.fn("Development.save")(function* (
    session: AuthenticatedSession,
    input: Exclude<
      CodeAgentDevelopmentCommand,
      { action: "plan" | "start-author" | "start-reviewer" }
    >,
  ) {
    yield* review.authorize(session);
    const payload = yield* toJson([session.subject, session.sessionId, input]);
    const [previous] = yield* db<{
      payload: string;
      id: string;
    }>`SELECT payload,result_id AS id FROM development_command WHERE id=${input.commandId}`;
    if (previous) {
      if (payload !== previous.payload)
        return yield* failed("This command was already used with different input.");
      return previous.id;
    }
    const now = yield* Clock.currentTimeMillis;
    let id = yield* newId;
    switch (input.action) {
      case "create-project":
        yield* db`INSERT INTO development_project VALUES(${id},${input.name})`;
        if (input.knowledgePath != null)
          yield* Vault.setKnowledgeVaultPath(
            db,
            { projectId: id, path: input.knowledgePath },
            session.sessionId,
          );
        break;
      case "save-repository": {
        yield* requireProject(input.projectId);
        const folder = input.folder.trim(),
          branch = input.baseBranch.trim();
        if (input.repositoryId !== undefined) {
          id = input.repositoryId;
          const [repo] =
            yield* db<Repo>`${allRepos} WHERE id=${id} AND project_id=${input.projectId}`;
          if (!repo || repo.version !== input.expectedVersion)
            return yield* failed("The repository changed. Refresh and try again.");
          yield* db`UPDATE development_repository SET version=version+1,name=${input.name},folder=${folder},base_branch=${branch} WHERE id=${id}`;
        } else {
          yield* db`INSERT INTO development_repository VALUES(${id},${input.projectId},1,${input.name},${folder},${branch})`;
        }
        break;
      }
      case "submit":
        yield* requireProject(input.projectId);
        yield* db`INSERT INTO development_request VALUES(${id},${input.projectId},${input.requirement},${now})`;
        break;
      case "select-route": {
        const req = yield* request(input.requestId);
        const [current] = yield* routeFor(req.id);
        if ((current?.version ?? 0) !== input.expectedVersion)
          return yield* failed("The route changed. Refresh and try again.");
        const [plan] =
          yield* db<Attempt>`${allAttempts} WHERE request_id=${req.id} AND kind='plan' AND result IS NOT NULL`;
        if (!plan)
          return yield* failed("Wait for the route recommendation before confirming a route.");
        const recommendation = yield* fromJson(CodeAgentRecommendation)(plan.result);
        if (recommendation.question && !input.note.trim())
          return yield* failed("Record the owner clarification before confirming the route.");
        if (input.route === "simple" && !input.repositoryId)
          return yield* failed("Select the repository for the simple route.");
        if (
          input.repositoryId &&
          !(yield* db`SELECT 1 FROM development_repository WHERE id=${input.repositoryId} AND project_id=${req.projectId}`)
            .length
        )
          return yield* failed("The selected repository does not belong to this project.");
        const [author] =
          yield* db<Attempt>`${allAttempts} WHERE request_id=${req.id} AND kind='author' AND route_version=${input.expectedVersion}`;
        if (author?.result === null) {
          const { status } = yield* hostStatus(author.hostRunId);
          if (!["cancelled", "stopped", "skipped"].includes(status))
            return yield* failed(
              "Stop the current author task before confirming a different route.",
            );
        }
        let approvedDependency;
        if (input.dependency) {
          if (!input.repositoryId)
            return yield* failed("Choose a repository before confirming its dependency range.");
          const { preview } = yield* dependencyScope(
            {
              requestId: req.id,
              expectedVersion: input.expectedVersion,
              repositoryId: input.repositoryId,
              start: input.dependency.start,
              targetBranch: input.dependency.targetBranch,
            },
            input.expectedVersion,
          );
          if (preview.fingerprint !== input.dependency.fingerprint)
            return yield* failed(
              "The dependency comparison changed. Review the new diff before confirming.",
            );
          approvedDependency = preview;
        }
        id = req.id;
        yield* db`INSERT INTO development_route VALUES(${id},${input.expectedVersion + 1},${input.route},${input.repositoryId},${input.note},
          ${now},${session.subject},${session.sessionId})`;
        if (approvedDependency)
          yield* db`INSERT INTO development_dependency VALUES(${id},${input.expectedVersion + 1},${DependencyScope.encodePreview(approvedDependency)},${approvedDependency.fingerprint})`;
        yield* captureAssetSnapshot(
          db,
          id,
          input.expectedVersion + 1,
          req.projectId,
          1,
          session.sessionId,
          input.note,
        );
        break;
      }
    }
    yield* db`INSERT INTO development_command VALUES(${input.commandId},${payload},${id})`;
    return id;
  }, db.withTransaction);
  const write = Effect.fn("CodeAgentDevelopment.write")(function* (
    session: AuthenticatedSession,
    input: CodeAgentDevelopmentCommand,
    hostWorkflows: Workflows["Service"],
  ) {
    if (input.action === "start-reviewer") {
      yield* review.authorize(session);
      const profile = yield* roles.resolve(input.profileId, "reviewer");
      const id = yield* db.withTransaction(
        Effect.gen(function* () {
          yield* review.authorize(session);
          if (input.expectedAttemptId !== undefined) {
            const [prior] = yield* db<{
              hostRunId: string | null;
            }>`SELECT host_run_id AS hostRunId FROM route_review_attempt
              WHERE attempt_id=${input.expectedAttemptId} AND request_id=${input.requestId} AND route_version=${input.version}`;
            if (
              !prior ||
              !["cancelled", "stopped", "skipped", "failed"].includes(
                (yield* hostStatus(prior.hostRunId)).status,
              )
            )
              return yield* failed(
                "This reviewer attempt must end before assigning a replacement.",
              );
          }
          return yield* stages.prepareRouteReview(
            {
              ...profile,
              profileId: profile.id,
              requestId: input.requestId,
              routeVersion: input.version,
            },
            input.expectedAttemptId,
          );
        }),
      );
      yield* stages.deliver(id).pipe(Effect.provideService(Workflows, hostWorkflows));
      return { id };
    }
    if (input.action !== "plan" && input.action !== "start-author") {
      const id = yield* save(session, input);
      if (input.action === "create-project" || input.action === "save-repository") {
        const projectId = input.action === "create-project" ? id : input.projectId;
        yield* Vault.syncKnowledgeVault(db, projectId).pipe(Effect.ignore);
      }
      return { id };
    }
    const id = yield* reserve(session, input);
    yield* deliver(id, hostWorkflows);
    return { id };
  }, guard);

  const assignment = Effect.fn("Development.assignment")(function* (id: string, runId: string) {
    const run =
      yield* host`SELECT 1 FROM workflow_runs WHERE run_id=${runId} AND workflow=${DEVELOPMENT_WORKFLOW}
      AND version=${DEVELOPMENT_VERSION} AND idempotency_key=${id}`;
    if (!run.length) return yield* failed("The workflow run does not match the development task.");
    yield* bind(id, runId);
    const a = yield* getAttempt(id);
    const req = yield* request(a.requestId);
    const role = yield* roles.resolve(a.profileId, "author");
    if (role.instanceId !== a.instanceId || role.model !== a.model || role.policyId !== a.policyId)
      return yield* failed("The assigned Codex profile changed after this task was saved.");
    if (a.kind === "plan") {
      const repos = yield* db<Repo>`${allRepos} WHERE project_id=${req.projectId}`;
      const inspected = yield* Effect.forEach(
        repos,
        (repo) =>
          checkRepo(repo).pipe(
            Effect.result,
            Effect.map((result) => ({ repo, result })),
          ),
        { concurrency: 4 },
      );
      const catalog = inspected.map(({ repo: { id, name }, result }) =>
        result._tag === "Success"
          ? { id, name, ready: true }
          : { id, name, ready: false, blocker: result.failure.message },
      );
      const entries = yield* captureKnowledgeContext(db, {
        attemptId: a.id,
        projectId: req.projectId,
        requestId: req.id,
        routeVersion: 0,
        query: [req.requirement, ...repos.map((repo) => repo.name)].join("\n"),
        verifyCommit: (sha) =>
          Effect.forEach(
            inspected,
            ({ repo, result }) =>
              result._tag === "Failure"
                ? Effect.succeed(null)
                : git
                    .contains(result.success.folder, sha, result.success.baseSha)
                    .pipe(Effect.map((verified) => (verified ? repo.id : null))),
            { concurrency: 4 },
          ).pipe(Effect.map((matches) => matches.filter((value) => value !== null))),
      });
      return {
        a,
        cwd: role.project,
        brief: [
          "Recommend a route. Use simple for a bounded change in one repository, or full for cross-repository or public contract changes.",
          "For the selected repository use its exact id from the catalog, or null when one cannot be identified.",
          "Provide specific observable acceptance conditions. Use question only for missing information the owner must supply.",
          "Report your recommendation with t3_submit_output. Do not modify files.",
          "Repository catalog: " + (yield* toJson(catalog)),
          "Owner requirement: " + req.requirement,
          ...knowledgeBrief(entries),
        ].join("\n\n"),
      };
    }
    const [choice] = yield* routeFor(req.id);
    if (choice?.version !== a.routeVersion || !a.repositorySnapshot)
      return yield* failed("The assigned route is no longer current.");
    const snapshot = yield* fromJson(DevelopmentRepositorySnapshot)(a.repositorySnapshot);
    const [plan] = yield* db<Attempt>`${allAttempts} WHERE request_id=${req.id} AND kind='plan'`;
    const suggested = yield* fromJson(CodeAgentRecommendation)(plan?.result);
    const cwd = yield* git.prepare(a.id, snapshot);
    const documents =
      choice.route === "full" ? yield* approvedFullBrief(db, req.id, a.routeVersion) : "";
    const entries = yield* captureKnowledgeContext(db, {
      attemptId: a.id,
      projectId: req.projectId,
      requestId: req.id,
      routeVersion: a.routeVersion,
      query: [req.requirement, choice.note, ...suggested.acceptance, documents].join("\n"),
      verifyCommit: (sha) =>
        git
          .contains(cwd, sha, snapshot.baseSha)
          .pipe(Effect.map((verified) => (verified ? [snapshot.id] : []))),
    });
    return {
      a,
      cwd,
      brief: [
        "Implement the approved requirement in this assigned worktree for repository " +
          snapshot.id +
          ".",
        "Use the project test commands that can run locally. Preserve the staged baseline. The host will record a Git commit from your changes.",
        "If a new repository dependency or public contract change is necessary, leave the baseline intact and report outcome upgrade with the reason.",
        "Report the result with t3_submit_output. For a candidate, include a short summary and the checks you ran with their results.",
        "If this work uncovered a reusable fact or rule about the project that could change a future decision, add it to the candidate's optional knowledgeSuggestions (up to three). For each, write the finding, choose a project category, and describe the decision it supports, when it applies, and what would prompt a review if known. Omit this field when there is no reusable finding.",
        "Owner requirement: " + req.requirement,
        "Owner clarification: " + choice.note,
        ...(documents ? [documents] : []),
        "Acceptance: " + suggested.acceptance.join("\n"),
        ...knowledgeBrief(entries),
      ].join("\n\n"),
    };
  });

  const resolve = Effect.fn("Development.resolve")(function* (id: string, runId: string) {
    const { a, cwd, brief } = yield* assignment(id, runId);
    yield* projects.bootstrap({
      projectId: ProjectId.make(
        "codeagent-" + a.kind + "-" + (a.kind === "plan" ? a.profileId : a.id),
      ),
      commandId: CommandId.make("codeagent-project-" + id),
      title: a.kind === "plan" ? "codeAgent planning" : "codeAgent candidate",
      workspaceRoot: cwd,
    });
    return { kind: a.kind, project: cwd, brief, instanceId: a.instanceId, model: a.model };
  });
  const beforeLaunch = Effect.fn("Development.beforeLaunch")(function* (
    runId: string,
    project: string | undefined,
    instanceId: string | undefined,
    model: string | undefined,
    continuing: string | undefined,
  ) {
    const [a] = yield* db<Attempt>`${allAttempts} WHERE host_run_id=${runId}`;
    if (!a) return yield* failed("This workflow has no durable development assignment.");
    const { cwd } = yield* assignment(a.id, runId);
    const thread =
      a.kind === "author"
        ? DEVELOPMENT_AUTHOR_PREFIX + a.id
        : DEVELOPMENT_THREAD_PREFIX + "plan:" + a.id;
    if (
      project !== cwd ||
      instanceId !== a.instanceId ||
      model !== a.model ||
      (continuing !== undefined && continuing !== thread)
    )
      return yield* failed("The thread does not match the authorized development task.");
    yield* db`UPDATE development_attempt SET thread_id=${thread} WHERE id=${a.id} AND thread_id IS NULL`;
    return { thread, resume: a.threadId === thread };
  });
  const finish = Effect.fn("Development.finish")(function* (
    id: string,
    runId: string,
    threadId: string,
    value: ResultValue,
  ) {
    const a = yield* getAttempt(id);
    if (a.hostRunId !== runId || a.threadId !== threadId)
      return yield* failed("The result does not belong to the assigned task.");
    if (a.result !== null) return;
    if ("route" in value) {
      if (a.kind !== "plan")
        return yield* failed("The author must report a candidate or a new dependency.");
      const req = yield* request(a.requestId);
      if (
        value.repositoryId !== null &&
        !(yield* db`SELECT 1 FROM development_repository WHERE id=${value.repositoryId} AND project_id=${req.projectId}`)
          .length
      )
        return yield* failed("The recommendation refers to an unknown repository.");
      yield* db.withTransaction(
        Effect.gen(function* () {
          yield* recordKnowledgeCitations(db, id, value.knowledgeCitations);
          yield* db`UPDATE development_attempt SET result=${yield* toJson(value)} WHERE id=${id} AND result IS NULL`;
        }),
      );
      return;
    }
    if (a.kind !== "author") return yield* failed("The route recommendation is missing.");
    yield* assignment(id, runId);
    const result: typeof AuthorOutcome.Type =
      value.outcome === "upgrade"
        ? { outcome: "upgrade", reason: value.reason }
        : yield* Effect.gen(function* () {
            const snapshot = yield* fromJson(DevelopmentRepositorySnapshot)(a.repositorySnapshot);
            const receipt = yield* git.commit(id, snapshot);
            return {
              outcome: "candidate" as const,
              candidate: {
                repositoryId: snapshot.id,
                repositoryVersion: snapshot.version,
                baseBranch: snapshot.baseBranch,
                baseSha: snapshot.baseSha,
                ...receipt,
                ...(snapshot.dependency ? { dependency: snapshot.dependency } : {}),
                summary: value.summary,
                checks: value.checks,
                ...(value.knowledgeSuggestions === undefined
                  ? {}
                  : { knowledgeSuggestions: value.knowledgeSuggestions }),
              },
            };
          });
    yield* db.withTransaction(
      Effect.gen(function* () {
        const applied =
          yield* db`UPDATE development_attempt SET result=${yield* toJson(result)} WHERE id=${id} AND result IS NULL RETURNING id`;
        if (applied.length === 0) return;
        if (value.outcome === "candidate")
          yield* recordKnowledgeCitations(db, id, value.knowledgeCitations);
        if (result.outcome === "candidate" && result.candidate.knowledgeSuggestions?.length) {
          const req = yield* request(a.requestId);
          for (const index of result.candidate.knowledgeSuggestions.keys()) {
            yield* captureSuggestion(req.projectId, a, result.candidate, index);
          }
        }
      }),
    );
  });
  return {
    read,
    write,
    knowledgeProjects,
    publishedKnowledge,
    captureList,
    captureGet,
    captureProposals,
    captureReceipt,
    captureWrite,
    captureVersion,
    captureAuthor,
    chatReceipts,
    chatSource,
    chatShare,
    chatExcerpt,
    readKnowledge,
    writeKnowledge,
    previewDependency,
    recover,
    resolve,
    beforeLaunch,
    finish,
  };
});

export class Development extends Context.Service<Development, Effect.Success<typeof make>>()(
  "t3/codeagent/Development",
) {}
export const layer = Layer.effect(Development, make);
