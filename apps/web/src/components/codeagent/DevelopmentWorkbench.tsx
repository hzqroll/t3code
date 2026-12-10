import { DependencyDiff, DependencyRouteForm } from "./DependencyRouteForm";
import { AcceptanceWorkbench } from "./AcceptanceWorkbench";
import { GovernanceWorkbench } from "./GovernanceWorkbench";
import { DeploymentWorkbench } from "./DeploymentWorkbench";
import { KnowledgeCaptureAuthorSuggestions } from "./KnowledgeCaptureWorkbench";
import {
  KnowledgeDirectoryInput,
  KnowledgeWorkbench,
  useWorkbenchProject,
} from "./KnowledgeWorkbench";
import { CommandId, ThreadId, type EnvironmentId } from "@t3tools/contracts";
import type {
  CodeAgentDevelopmentCommand,
  CodeAgentDevelopmentState,
  CodeAgentPendingKnowledgeProposal,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useId, useState, type FormEvent } from "react";

import { randomUUID } from "~/lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { codeAgentDevelopment, codeAgentDevelopmentWrite } from "../../state/codeAgent";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

type Project = CodeAgentDevelopmentState["projects"][number];
type Repository = Project["repositories"][number];
type Request = Project["requests"][number];
type Attempt = Request["attempts"][number];
type Run = (command: CodeAgentDevelopmentCommand, done?: (id: string) => void) => void;

const newCommand = () => CommandId.make(randomUUID());
const field = (data: FormData, name: string) => String(data.get(name) ?? "").trim();
const fieldData = (event: FormEvent<HTMLFormElement>) => {
  event.preventDefault();
  return new FormData(event.currentTarget);
};
const label = "grid gap-1 text-sm";
const select =
  "h-9 w-full rounded-md border bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-ring";

function RepositoryForm({
  projectId,
  existing,
  run,
  disabled,
}: {
  projectId: string;
  existing?: Repository;
  run: Run;
  disabled: boolean;
}) {
  const gt = useGT();
  return (
    <form
      method="post"
      aria-label={existing ? gt`Edit repository` : gt`Register repository`}
      onSubmit={(event) => {
        const data = fieldData(event);
        const name = field(data, "name");
        if (name)
          run({
            action: "save-repository",
            commandId: newCommand(),
            projectId,
            name,
            folder: field(data, "folder"),
            baseBranch: field(data, "branch"),
            ...(existing ? { repositoryId: existing.id, expectedVersion: existing.version } : {}),
          });
      }}
    >
      <fieldset disabled={disabled} className="space-y-3">
        <legend className="sr-only">
          {existing ? <T>Edit repository</T> : <T>Register repository</T>}
        </legend>
        <label className={label}>
          <span>
            <T>Repository name</T>
          </span>
          <Input name="name" required maxLength={120} defaultValue={existing?.name} />
        </label>
        <label className={label}>
          <span>
            <T>Local checkout path</T>
          </span>
          <Input
            name="folder"
            defaultValue={existing?.folder}
            maxLength={4096}
            spellCheck={false}
            autoCapitalize="none"
          />
        </label>
        <label className={label}>
          <span>
            <T>Base branch</T>
          </span>
          <Input
            name="branch"
            defaultValue={existing?.baseBranch}
            maxLength={255}
            spellCheck={false}
            autoCapitalize="none"
          />
        </label>
        <Button type="submit" size="sm" variant="outline">
          {existing ? <T>Save repository</T> : <T>Register repository</T>}
        </Button>
      </fieldset>
    </form>
  );
}

function RoleKnowledge({ knowledge }: { knowledge: NonNullable<Attempt["knowledge"]> }) {
  if (knowledge.provided.length === 0 && knowledge.cited.length === 0) return null;
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer">
        <T>Knowledge references</T>
      </summary>
      <dl className="space-y-2">
        <div>
          <dt className="font-medium">
            <T>Knowledge provided to this role</T>
          </dt>
          <dd>
            <ul className="space-y-1">
              {knowledge.provided.map((item) => (
                <li className="break-words" key={item.reference}>
                  <code>{item.reference}</code>
                </li>
              ))}
            </ul>
          </dd>
        </div>
        <div>
          <dt className="font-medium">
            <T>Knowledge cited by this role</T>
          </dt>
          <dd>
            {knowledge.cited.length === 0 ? (
              <T>None</T>
            ) : (
              <ul className="space-y-1">
                {knowledge.cited.map((item) => (
                  <li className="break-words" key={item.reference}>
                    <code>{item.reference}</code> · {item.use}
                  </li>
                ))}
              </ul>
            )}
          </dd>
        </div>
      </dl>
    </details>
  );
}

function RequirementDetails({
  projectId,
  captureSupported,
  focusedProposal,
  requests,
  acceptanceSupported,
  dependencySupported,
  request,
  repositories,
  profiles,
  reviewerProfiles,
  env,
  run,
  disabled,
}: {
  projectId: string;
  captureSupported: boolean;
  focusedProposal?: CodeAgentPendingKnowledgeProposal | undefined;
  acceptanceSupported: boolean;
  dependencySupported: boolean;
  requests: readonly Request[];
  request: Request;
  repositories: ReadonlyArray<Repository>;
  profiles: CodeAgentDevelopmentState["profiles"];
  reviewerProfiles: NonNullable<CodeAgentDevelopmentState["reviewerProfiles"]>;
  env: EnvironmentId;
  run: Run;
  disabled: boolean;
}) {
  const gt = useGT();
  const chosen = request.decisions[0];
  const plan = request.attempts.find((task) => task.kind === "plan");
  const author = request.attempts.find(
    (task) => task.kind === "author" && task.routeVersion === chosen?.version,
  );
  const reviewer = request.attempts.find(
    (task) => task.kind === "reviewer" && task.routeVersion === chosen?.version,
  );
  const canStartReviewer =
    !reviewer || ["cancelled", "stopped", "skipped", "failed"].includes(reviewer.status);
  const current = request.outcomes.find((entry) => entry.routeVersion === chosen?.version);
  const repo = repositories.find((r) => r.id === chosen?.repositoryId);
  const [editingRoute, setEditingRoute] = useState(!chosen);
  const canChangeRoute =
    !author || !!current || ["cancelled", "skipped", "stopped"].includes(author.status);
  const confirmed = chosen?.route === "simple" && repo !== undefined && !repo.blocker;
  const routeLabel = (value: "simple" | "full") =>
    value === "simple" ? gt`Simple route` : gt`Full route`;

  return (
    <div className="space-y-4 rounded-lg border p-4">
      <h4 className="font-medium break-words">{request.requirement}</h4>
      {!plan &&
        (profiles.length === 0 ? (
          <p role="status" className="text-sm">
            <T>Saved. Connect an approved Codex profile to get a recommendation.</T>
          </p>
        ) : (
          <form
            method="post"
            aria-label={gt`Get route recommendation`}
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              const data = fieldData(event);
              run({ action: "plan", requestId: request.id, profileId: field(data, "profile") });
            }}
          >
            <label className={label}>
              <span>
                <T>Codex profile</T>
              </span>
              <select name="profile" className={select} disabled={disabled}>
                {profiles.map((p) => (
                  <option value={p.id} key={p.id}>
                    {p.id} · {p.model}
                  </option>
                ))}
              </select>
            </label>
            <Button type="submit" size="sm" disabled={disabled}>
              <T>Get route recommendation</T>
            </Button>
          </form>
        ))}
      {request.recommendation && (
        <div className="space-y-2 text-sm">
          <h5 className="font-medium">
            <T>Recommended route</T> · {routeLabel(request.recommendation.route)}
          </h5>
          <p>{request.recommendation.reason}</p>
          <h5 className="font-medium">
            <T>Acceptance criteria</T>
          </h5>
          <ul className="list-disc space-y-1 ps-5">
            {[...new Set(request.recommendation.acceptance)].map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
          {request.recommendation.question && (
            <p>
              <T>Open question</T> · {request.recommendation.question}
            </p>
          )}
        </div>
      )}
      {chosen && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <p>
            <T>Confirmed route</T> · {routeLabel(chosen.route)} · <T>Revision</T> {chosen.version}
            {repo ? " · " + repo.name : ""}
          </p>
          {canChangeRoute && !editingRoute && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => setEditingRoute(true)}
            >
              <T>Change route</T>
            </Button>
          )}
        </div>
      )}
      {request.recommendation && editingRoute && (
        <DependencyRouteForm
          {...{ env, request, requests, repositories, dependencySupported, disabled }}
          onConfirm={(command) => run(command, () => setEditingRoute(false))}
          onCancel={() => setEditingRoute(false)}
        />
      )}
      {chosen?.route === "full" && (
        <p role="status" className="text-sm">
          <T>Full route requires approved requirements and a technical plan before coding.</T>
        </p>
      )}
      {chosen?.route === "simple" && repo?.blocker && (
        <p role="status" className="text-sm">
          {repo.name} · {repo.blocker}
        </p>
      )}
      {confirmed && !author && !editingRoute && (
        <Button
          type="button"
          size="sm"
          disabled={disabled}
          onClick={() =>
            run({ action: "start-author", requestId: request.id, version: chosen.version })
          }
        >
          <T>Start author</T>
        </Button>
      )}
      {request.attempts.length > 0 && (
        <ul aria-label={gt`Development tasks`} className="space-y-2 text-sm">
          {request.attempts.map((task) => (
            <li key={task.id} className="space-y-1 border-s-2 ps-3">
              <p className="font-medium">
                {task.kind === "plan" ? (
                  <T>Route recommendation</T>
                ) : task.kind === "author" ? (
                  <T>Author</T>
                ) : (
                  <T>Reviewer</T>
                )}{" "}
                · {task.model} · {task.status}
                {task.kind !== "plan" && (
                  <>
                    {" "}
                    · <T>Revision</T> {task.routeVersion}
                  </>
                )}
              </p>
              {task.detail && <p>{task.detail}</p>}
              {task.review && (
                <div className="space-y-1">
                  <h5 className="font-medium">
                    <T>Reviewer findings</T>
                  </h5>
                  <p className="whitespace-pre-wrap break-words">{task.review.summary}</p>
                  {task.review.findings.length > 0 && (
                    <ul className="list-disc space-y-1 ps-5">
                      {[...new Set(task.review.findings)].map((finding) => (
                        <li className="whitespace-pre-wrap break-words" key={finding}>
                          {finding}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {task.knowledge && <RoleKnowledge knowledge={task.knowledge} />}
              {task.threadId && (
                <Link
                  className="underline underline-offset-4"
                  to="/$environmentId/$threadId"
                  params={{ environmentId: env, threadId: ThreadId.make(task.threadId) }}
                >
                  <T>Open thread</T>
                </Link>
              )}
              {task.hostRunId && (
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <Link
                    className="underline underline-offset-4"
                    to="/workflows"
                    search={{ env, run: task.hostRunId }}
                  >
                    <T>Open run</T>
                  </Link>
                  <code className="break-all text-xs text-muted-foreground">{task.hostRunId}</code>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {acceptanceSupported && chosen && (
        <GovernanceWorkbench
          focusedProposal={focusedProposal}
          historicalRoutes={request.decisions
            .filter((d) => d.route === "full" && d.version !== chosen.version)
            .map((d) => d.version)}
          projectId={projectId}
          captureSupported={captureSupported}
          key={[env, request.id, chosen.version].join(":")}
          env={env}
          requestId={request.id}
          routeVersion={chosen.version}
          route={chosen.route}
          outcomes={request.outcomes}
          disabled={disabled}
        />
      )}
      {acceptanceSupported && chosen && current?.result.outcome === "candidate" && (
        <>
          <DeploymentWorkbench
            key={[request.id, chosen.version].join(":")}
            choices={requests.flatMap((r) => {
              const decision = r.decisions[0];
              const outcome = r.outcomes.find((o) => o.routeVersion === decision?.version);
              return decision && outcome?.result.outcome === "candidate"
                ? [
                    {
                      requestId: r.id,
                      version: decision.version,
                      name: r.requirement + " · " + outcome.result.candidate.sha.slice(0, 10),
                    },
                  ]
                : [];
            })}
            env={env}
            requestId={request.id}
            routeVersion={chosen.version}
            disabled={disabled}
          />
          <AcceptanceWorkbench
            projectId={projectId}
            captureSupported={captureSupported}
            key={current.result.candidate.sha}
            env={env}
            requestId={request.id}
            routeVersion={chosen.version}
            candidate={current.result.candidate}
            disabled={disabled}
          />
        </>
      )}
      {request.outcomes.map(({ routeVersion, result, attemptId }) => (
        <div key={routeVersion} className="space-y-2 rounded-lg border p-3 text-sm">
          <h5 className="font-medium">
            {result.outcome === "upgrade" ? (
              <T>Route upgrade requested</T>
            ) : (
              <T>Candidate commit</T>
            )}
            {" · "}
            <T>Revision</T> {routeVersion}
          </h5>
          {result.outcome === "upgrade" ? (
            <p>{result.reason}</p>
          ) : (
            <>
              <p>{result.candidate.summary}</p>
              <code className="block break-all">{result.candidate.sha}</code>
              <p className="break-all font-mono text-xs">{result.candidate.branch}</p>
              <p className="break-all font-mono text-xs">{result.candidate.worktree}</p>
              <p className="break-all text-xs">
                <T>Base branch</T> · {result.candidate.baseBranch} · {result.candidate.baseSha}
              </p>
              <p className="text-xs">
                <T>Repository</T> ·{" "}
                {repositories.find((repo) => repo.id === result.candidate.repositoryId)?.name ??
                  result.candidate.repositoryId}{" "}
                · <T>Revision</T> {result.candidate.repositoryVersion}
              </p>
              {captureSupported && attemptId && (
                <KnowledgeCaptureAuthorSuggestions
                  environmentId={env}
                  projectId={projectId}
                  requestId={request.id}
                  attemptId={attemptId}
                  candidate={result.candidate}
                />
              )}
              {result.candidate.checks.length > 0 && (
                <ul className="list-disc space-y-1 ps-5">
                  {[...new Set(result.candidate.checks)].map((check) => (
                    <li key={check}>{check}</li>
                  ))}
                </ul>
              )}
              {chosen?.version === routeVersion &&
                reviewerProfiles.length > 0 &&
                canStartReviewer && (
                  <form
                    method="post"
                    className="flex flex-wrap items-end gap-2"
                    onSubmit={(event) => {
                      const profileId = field(fieldData(event), "profile");
                      if (profileId)
                        run({
                          action: "start-reviewer",
                          requestId: request.id,
                          version: routeVersion,
                          profileId,
                          ...(reviewer ? { expectedAttemptId: reviewer.id } : {}),
                        });
                    }}
                  >
                    <label className={label}>
                      <span>
                        <T>Reviewer profile</T>
                      </span>
                      <select name="profile" className={select} disabled={disabled}>
                        {reviewerProfiles.map((profile) => (
                          <option key={profile.id} value={profile.id}>
                            {profile.id} · {profile.model}
                          </option>
                        ))}
                      </select>
                    </label>
                    <Button type="submit" size="sm" disabled={disabled}>
                      <T>Start reviewer</T>
                    </Button>
                  </form>
                )}
            </>
          )}
        </div>
      ))}
      {request.decisions.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer">
            <T>Route history</T>
          </summary>
          <ol className="mt-2 space-y-1 ps-4">
            {request.decisions.map((decision) => (
              <li key={decision.version}>
                <T>Revision</T> {decision.version} · {routeLabel(decision.route)}
                {decision.note && <p className="text-muted-foreground">{decision.note}</p>}
                {decision.dependency && <DependencyDiff preview={decision.dependency} />}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

export function DevelopmentWorkbench({
  env,
  writable,
  acceptanceSupported = false,
  dependencySupported = false,
  knowledgeSupported = false,
  captureSupported = false,
}: {
  acceptanceSupported?: boolean;
  dependencySupported?: boolean;
  knowledgeSupported?: boolean;
  captureSupported?: boolean;
  env: EnvironmentId;
  writable: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const title = useId();
  const query = useEnvironmentQuery(codeAgentDevelopment({ environmentId: env, input: {} }), m);
  const send = useAtomCommand(codeAgentDevelopmentWrite, { reportFailure: false });
  const [projectId, setProjectId] = useWorkbenchProject(env);
  const [knowledgePath, setKnowledgePath] = useState("");
  const [requestId, setRequestId] = useState("");
  const [focusedProposal, setFocusedProposal] = useState<CodeAgentPendingKnowledgeProposal | null>(
    null,
  );
  const [formKey, setFormKey] = useState("");
  const [repositoriesOpen, setRepositoriesOpen] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = query.isSuccess ? query.data : null;
  const project = data?.projects.find((p) => p.id === projectId) ?? data?.projects[0];
  const request = project?.requests.find((r) => r.id === requestId) ?? project?.requests.at(-1);
  const disabled = !writable || pending;
  const { refresh } = query;
  const running =
    request?.attempts.some((a) => ["queued", "running", "waiting"].includes(a.status)) ?? false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh this host's query on a timer only while its selected request has an active task.
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(refresh, 4000);
    return () => window.clearInterval(id);
  }, [refresh, running]);

  const run: Run = (input, done) => {
    if (disabled) return;
    setPending(true);
    setError(null);
    void send({ environmentId: env, input })
      .then((response) => {
        if (response._tag === "Failure") setError(formatEnvironmentQueryError(response.cause, m));
        else {
          done?.(response.value.id);
          refresh();
        }
      })
      .finally(() => setPending(false));
  };
  return (
    <section className="space-y-5 border-y py-5" aria-labelledby={title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={title} className="font-semibold">
          <T>Development requests</T>
        </h3>
        <Button type="button" size="sm" variant="ghost" onClick={refresh}>
          <T>Refresh</T>
        </Button>
      </div>
      {(error || query.error) && (
        <p role="alert" className="rounded-md border p-3 text-sm">
          {error ?? query.error}
        </p>
      )}
      {!data && !query.error && (
        <p role="status" className="text-sm">
          <T>Loading…</T>
        </p>
      )}
      {data && (
        <>
          {project && (
            <label className={label}>
              <span>
                <T>Project</T>
              </span>
              <select
                className={select}
                value={project.id}
                onChange={(event) => {
                  setProjectId(event.target.value);
                  setRequestId("");
                  setFocusedProposal(null);
                  setKnowledgePath("");
                  setError(null);
                }}
              >
                {data.projects.map((item) => (
                  <option value={item.id} key={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {writable && (
            <details open={project ? undefined : true}>
              <summary className="cursor-pointer text-sm font-medium">
                <T>New project</T>
              </summary>
              <form
                key={project?.id ?? "first"}
                method="post"
                aria-label={gt`New project`}
                className="mt-3 space-y-2"
                onSubmit={(event) => {
                  const name = field(fieldData(event), "name");
                  if (name) {
                    const path = knowledgePath.trim();
                    run(
                      {
                        action: "create-project",
                        commandId: newCommand(),
                        name,
                        ...(knowledgeSupported && path ? { knowledgePath: path } : {}),
                      },
                      (id) => {
                        setProjectId(id);
                        setKnowledgePath("");
                      },
                    );
                  }
                }}
              >
                <label className={label}>
                  <span>
                    <T>Project name</T>
                  </span>
                  <Input name="name" required maxLength={120} disabled={disabled} />
                </label>
                {knowledgeSupported && (
                  <KnowledgeDirectoryInput
                    value={knowledgePath}
                    onChange={setKnowledgePath}
                    disabled={disabled}
                  />
                )}
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" size="sm" disabled={disabled}>
                    <T>Create project</T>
                  </Button>
                  {knowledgeSupported && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={disabled}
                      onClick={() => setKnowledgePath("")}
                    >
                      <T>Use project directory</T>
                    </Button>
                  )}
                </div>
              </form>
            </details>
          )}
          {project && (
            <>
              <details
                open={repositoriesOpen}
                onToggle={(event) => setRepositoriesOpen(event.currentTarget.open)}
              >
                <summary className="cursor-pointer text-sm font-medium">
                  <T>Repositories</T> · {project.repositories.length}
                </summary>
                <div className="mt-3 space-y-4">
                  {project.repositories.map((r) => (
                    <div key={r.id} className="space-y-2 border-s-2 ps-3 text-sm">
                      <p className="font-medium">
                        {r.name} · <T>Revision</T> {r.version}
                      </p>
                      {r.blocker ? (
                        <p>{r.blocker}</p>
                      ) : (
                        <p className="break-all font-mono text-xs">
                          {r.baseBranch} · {r.baseSha}
                        </p>
                      )}
                      {writable && (
                        <details>
                          <summary className="cursor-pointer">
                            <T>Edit repository</T>
                          </summary>
                          <div className="mt-2">
                            <RepositoryForm
                              key={r.version}
                              projectId={project.id}
                              existing={r}
                              disabled={disabled}
                              run={run}
                            />
                          </div>
                        </details>
                      )}
                    </div>
                  ))}
                  {writable && (
                    <RepositoryForm
                      key={project.id + ":" + formKey}
                      projectId={project.id}
                      disabled={disabled}
                      run={(input) => run(input, setFormKey)}
                    />
                  )}
                </div>
              </details>
              {knowledgeSupported && (
                <KnowledgeWorkbench
                  onOpenProposal={
                    acceptanceSupported
                      ? (proposal) => {
                          setFocusedProposal({ ...proposal });
                          setRequestId(proposal.requestId);
                        }
                      : undefined
                  }
                  key={project.id}
                  env={env}
                  projectId={project.id}
                  writable={writable}
                  captureSupported={captureSupported}
                />
              )}
              {writable && (
                <form
                  key={project.id + ":" + (request?.id ?? "first")}
                  method="post"
                  aria-label={gt`Save requirement`}
                  className="space-y-2"
                  onSubmit={(event) => {
                    const requirement = field(fieldData(event), "requirement");
                    if (requirement)
                      run(
                        {
                          action: "submit",
                          commandId: newCommand(),
                          projectId: project.id,
                          requirement,
                        },
                        setRequestId,
                      );
                  }}
                >
                  <label className={label}>
                    <span>
                      <T>One-sentence requirement</T>
                    </span>
                    <Textarea
                      name="requirement"
                      rows={3}
                      required
                      maxLength={2000}
                      disabled={disabled}
                    />
                  </label>
                  <Button type="submit" size="sm" disabled={disabled}>
                    <T>Save requirement</T>
                  </Button>
                </form>
              )}
              {project.requests.length > 1 && (
                <label className={label}>
                  <span>
                    <T>Saved requirements</T>
                  </span>
                  <select
                    className={select}
                    value={request?.id}
                    onChange={(event) => {
                      setFocusedProposal(null);
                      setRequestId(event.target.value);
                    }}
                  >
                    {project.requests.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.requirement}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {request && (
                <RequirementDetails
                  focusedProposal={
                    focusedProposal?.requestId === request.id ? focusedProposal : undefined
                  }
                  projectId={project.id}
                  captureSupported={writable && captureSupported}
                  requests={project.requests}
                  acceptanceSupported={acceptanceSupported}
                  dependencySupported={dependencySupported}
                  key={
                    request.id +
                    ":" +
                    (request.decisions[0]?.version ?? 0) +
                    ":" +
                    !!request.recommendation
                  }
                  request={request}
                  repositories={project.repositories}
                  profiles={data.profiles}
                  reviewerProfiles={data.reviewerProfiles ?? []}
                  env={env}
                  run={run}
                  disabled={disabled}
                />
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
