import { CommandId, ProjectId, CodeAgentRouteReviewResult } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Database } from "./Database.ts";
import { RoleProfiles } from "./RoleProfiles.ts";
import { STAGE_VERSION, STAGE_WORKFLOW, StageDispatch, StageError } from "./StageDispatch.ts";
import { allowedRoleTool, DEVELOPMENT_THREAD_PREFIX, ROLE_THREAD_PREFIX } from "./roleIsolation.ts";
import { approvedFullBrief } from "./GovernanceBaseline.ts";
import { DevelopmentGit } from "./DevelopmentGit.ts";
import {
  captureKnowledgeContext,
  knowledgeBrief,
  recordKnowledgeCitations,
} from "./KnowledgeContext.ts";
import { DevelopmentAccess } from "./DevelopmentAccess.ts";
import * as Option from "effect/Option";
import { ProjectService } from "../project/ProjectService.ts";

export { ROLE_THREAD_PREFIX };

const encodeReview = Schema.encodeEffect(Schema.fromJsonString(CodeAgentRouteReviewResult));

const make = Effect.gen(function* () {
  const hostDb = yield* SqlClient.SqlClient;
  const db = yield* Database;
  const roles = yield* RoleProfiles;
  const stages = yield* StageDispatch;
  const development = yield* Effect.serviceOption(DevelopmentAccess);
  const git = yield* Effect.serviceOption(DevelopmentGit);
  const projects = yield* Effect.serviceOption(ProjectService);
  const assignment = Effect.fn("CodeAgentStage.assignment")(function* (
    attemptId: string,
    runId: string,
  ) {
    const rows =
      yield* hostDb`SELECT 1 FROM workflow_runs WHERE run_id=${runId} AND workflow=${STAGE_WORKFLOW}
      AND version=${STAGE_VERSION} AND idempotency_key=${attemptId}`;
    if (!rows.length)
      return yield* new StageError({
        message: "The host run does not match the durable assignment.",
      });
    const attempt = yield* stages.get(attemptId);
    const profile = (yield* roles.list()).find(
      (p) => p.role === attempt.role && p.instanceId === attempt.instanceId,
    );
    if (!profile)
      return yield* new StageError({ message: "The isolated role profile is unavailable." });
    const checked = yield* roles.resolve(profile.id, profile.role);
    if (
      checked.policyId !== attempt.policyId ||
      checked.project !== attempt.project ||
      checked.model !== attempt.model
    )
      return yield* new StageError({
        message: "The approved model, workspace or execution policy has changed.",
      });
    if ("requestId" in attempt) {
      if (Option.isNone(git) || Option.isNone(projects))
        return yield* new StageError({ message: "The candidate repository is unavailable." });
      const repository = git.value;
      const { id, projectId, requirement, note, route, candidate } = yield* stages.routeCandidate(
        attempt.requestId,
        attempt.routeVersion,
      );
      if (candidate.sha !== attempt.candidateSha)
        return yield* new StageError({ message: "The route candidate has changed." });
      const change = yield* repository.reviewPatch(id, candidate.baseSha, candidate.sha);
      const approved =
        route === "full"
          ? yield* approvedFullBrief(db, attempt.requestId, attempt.routeVersion)
          : "";
      const entries = yield* captureKnowledgeContext(db, {
        attemptId,
        projectId,
        requestId: attempt.requestId,
        routeVersion: attempt.routeVersion,
        query: [
          requirement,
          note,
          approved,
          candidate.summary,
          ...candidate.checks,
          change.patch,
        ].join("\n"),
        verifyCommit: (sha) =>
          repository
            .contains(change.workspace, sha, candidate.baseSha)
            .pipe(Effect.map((verified) => (verified ? [candidate.repositoryId] : []))),
      });
      yield* projects.value.bootstrap({
        projectId: ProjectId.make("codeagent-reviewer-" + profile.id),
        commandId: CommandId.make("codeagent-reviewer-project-" + attemptId),
        title: "codeAgent reviewer",
        workspaceRoot: checked.project,
      });
      yield* stages.bindRun(attemptId, runId);
      return {
        ...checked,
        routeReview: true,
        brief: [
          "Independently review the submitted candidate. State concrete findings and missing evidence. Report the summary and findings with t3_submit_output.",
          `Candidate ${candidate.sha} on baseline ${candidate.baseSha} in repository ${candidate.repositoryId}`,
          `Owner requirement: ${requirement}`,
          `Owner clarification: ${note}`,
          ...(approved ? [approved] : []),
          `Author summary: ${candidate.summary}`,
          `Author checks: ${candidate.checks.join("\n")}`,
          ...knowledgeBrief(entries),
          `Git diff${change.truncated ? " (truncated)" : ""}:\n${change.patch}`,
        ].join("\n\n"),
      };
    }
    const [artifact] = yield* db<{
      body: string;
    }>`SELECT body FROM artifact_revision r JOIN approval_decision d USING(revision)
      WHERE revision=${attempt.revision} AND r.body_hash=${attempt.bodyHash} AND d.decision='approve'
      AND revision=(SELECT MAX(revision) FROM artifact_revision)`;
    if (!artifact)
      return yield* new StageError({
        message: "The assignment no longer has the approved baseline.",
      });
    yield* stages.bindRun(attemptId, runId);
    const instruction =
      attempt.role === "author"
        ? "Write a concise acceptance checklist for this artifact."
        : [
            "Independently review the artifact. State what you checked and what evidence is missing.",
            ...(profile.testUrl
              ? [
                  "Open the assigned test page with preview_open: " + profile.testUrl,
                  "Use preview_snapshot to locate the control requested by the artifact, click it with preview_act, then use preview_snapshot to record the result.",
                ]
              : []),
          ].join("\n");
    return { ...checked, brief: instruction + "\n\n" + artifact.body };
  });
  const beforeLaunch = Effect.fn("CodeAgentStage.beforeLaunch")(function* (
    runId: string,
    threadId: string,
    project: string | undefined,
    instance: string | undefined,
    model: string | undefined,
  ) {
    const row = yield* stages.forRun(runId);
    const checked = yield* assignment(row.attemptId, runId);
    if (
      !threadId.startsWith(ROLE_THREAD_PREFIX) ||
      project !== checked.project ||
      instance !== checked.instanceId ||
      model !== checked.model
    )
      return yield* new StageError({ message: "The launch does not match the approved role." });
    const assignedThread = row.threadId ?? threadId;
    yield* stages.bindThread(row.attemptId, runId, assignedThread);
    return assignedThread;
  });
  const allow = Effect.fn("CodeAgentStage.allowTool")(function* (
    threadId: string,
    name: string,
    payload: unknown,
  ) {
    if (threadId.startsWith(DEVELOPMENT_THREAD_PREFIX))
      return (
        name === "t3_submit_output" &&
        Option.isSome(development) &&
        (yield* development.value.active(threadId)) !== null
      );
    const row = yield* stages.byThread(threadId);
    if (!allowedRoleTool(row.role, name) || ("requestId" in row && name !== "t3_submit_output"))
      return false;
    const live =
      yield* hostDb`SELECT 1 FROM workflow_runs WHERE run_id=${row.hostRunId} AND status IN ('running','waiting')`;
    if (!live.length || !row.hostRunId) return false;
    yield* assignment(row.attemptId, row.hostRunId);
    if (name === "t3_submit_output") return true;
    // Browser authority is limited to the test URL assigned to this reviewer.
    const profile = (yield* roles.list()).find(
      (p) => p.instanceId === row.instanceId && p.role === "reviewer",
    );
    if (!profile?.testUrl) return false;
    if (payload == null) return name === "preview_snapshot";
    if (typeof payload !== "object") return false;
    if (name === "preview_open")
      return (
        "url" in payload &&
        payload.url === profile.testUrl &&
        !("target" in payload) &&
        !("profileId" in payload) &&
        !("tabId" in payload)
      );
    if ("tabId" in payload) return false;
    return (
      name === "preview_snapshot" ||
      (name === "preview_act" && "action" in payload && payload.action === "click")
    );
  });
  const finish = Effect.fn("CodeAgentStage.finish")(function* (
    attemptId: string,
    runId: string,
    threadId: string,
    result?: typeof CodeAgentRouteReviewResult.Type,
  ) {
    const row = yield* stages.forRun(runId);
    if (row.attemptId !== attemptId || row.threadId !== threadId)
      return yield* new StageError({ message: "The result does not match the assigned thread." });
    if ("requestId" in row) {
      const [reported] = yield* db<{
        result: string | null;
      }>`SELECT result FROM route_review_attempt WHERE attempt_id=${attemptId}`;
      if (reported?.result) return;
      yield* assignment(attemptId, runId);
      if (!result) return yield* new StageError({ message: "The route review report is missing." });
      yield* db.withTransaction(
        Effect.gen(function* () {
          yield* recordKnowledgeCitations(db, attemptId, result.knowledgeCitations);
          yield* db`UPDATE route_review_attempt SET result=${yield* encodeReview(result)} WHERE attempt_id=${attemptId} AND result IS NULL`;
        }),
      );
      return;
    }
    yield* assignment(attemptId, runId);
    const profile = (yield* roles.list()).find((p) => p.instanceId === row.instanceId);
    if (row.role === "reviewer" && profile?.testUrl) {
      const evidence =
        yield* db`SELECT 1 FROM browser_action a JOIN browser_evidence e USING(receipt)
        WHERE a.attempt_id=${attemptId} AND a.url=${profile.testUrl} LIMIT 1`;
      if (!evidence.length)
        return yield* new StageError({
          message: "The assigned review page has no verified click and screenshot.",
        });
    }
  });
  return { assignment, beforeLaunch, allow, finish };
});
export class StageAccess extends Context.Service<StageAccess, Effect.Success<typeof make>>()(
  "t3/codeagent/StageAccess",
) {}
export const layer = Layer.effect(StageAccess, make);
