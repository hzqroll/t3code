import type {
  CodeAgentDependencyPreview,
  CodeAgentDependencyPreviewInput,
  CodeAgentDependencySource,
  CodeAgentDevelopmentCommand,
  CodeAgentDevelopmentState,
  EnvironmentId,
} from "@t3tools/contracts";
import { CommandId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { randomUUID } from "~/lib/utils";
import { codeAgentDependencyPreview } from "../../state/codeAgent";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

type Project = CodeAgentDevelopmentState["projects"][number];
type Request = Project["requests"][number];
type RouteChoice = Extract<CodeAgentDevelopmentCommand, { action: "select-route" }>;

export function DependencyDiff({ preview }: { preview: CodeAgentDependencyPreview }) {
  const gt = useGT();
  return (
    <section aria-label={gt`Dependency baseline preview`} className="space-y-2 text-sm">
      <p className="break-all font-medium">{preview.repository}</p>
      <dl className="grid gap-x-3 gap-y-1 sm:grid-cols-[auto_1fr]">
        <dt>
          <T>Starting branch</T>
        </dt>
        <dd className="break-all">
          {preview.startBranch} · <code>{preview.startSha}</code>
        </dd>
        <dt>
          <T>Pull request target</T>
        </dt>
        <dd className="break-all">
          {preview.targetBranch} · <code>{preview.targetSha}</code>
        </dd>
        <dt>
          <T>Merge base</T>
        </dt>
        <dd className="break-all font-mono">{preview.mergeBase}</dd>
      </dl>
      {preview.files.length ? (
        <details open>
          <summary>
            <T>Changes brought into the pull request</T> · {preview.files.length}
          </summary>
          <ul className="mt-1 space-y-1 ps-4 font-mono text-xs">
            {preview.files.map((file) => (
              <li key={file.path} className="break-all">
                {file.status} {file.path}
              </li>
            ))}
          </ul>
          <details>
            <summary>
              <T>View patch</T>
            </summary>
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all p-2 text-xs">
              {preview.patch}
            </pre>
          </details>
        </details>
      ) : (
        <p>
          <T>No changes from the pull request target.</T>
        </p>
      )}
    </section>
  );
}

export function DependencyRouteForm({
  env,
  request,
  requests,
  repositories,
  dependencySupported,
  disabled,
  onConfirm,
  onCancel,
}: {
  env: EnvironmentId;
  request: Request;
  requests: readonly Request[];
  repositories: Project["repositories"];
  dependencySupported: boolean;
  disabled: boolean;
  onConfirm: (command: RouteChoice) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const chosen = request.decisions[0];
  const [route, setRoute] = useState(chosen?.route ?? request.recommendation?.route ?? "simple");
  const [repoId, setRepoId] = useState(
    chosen?.repositoryId ?? request.recommendation?.repositoryId ?? "",
  );
  const repository = repositories.find((r) => r.id === repoId);
  const previous = chosen?.dependency;
  const [mode, setMode] = useState<"current" | "branch" | "candidate">(
    previous?.start.kind ?? "current",
  );
  const [startBranch, setStartBranch] = useState(
    previous?.start.kind === "branch" ? previous.start.branch : "",
  );
  const [sourceRequest, setSourceRequest] = useState(
    previous?.start.kind === "candidate" ? previous.start.requestId : "",
  );
  const [target, setTarget] = useState<string | null>(previous?.targetBranch ?? null);
  const targetBranch = (target ?? repository?.baseBranch ?? "").trim();
  const [input, setInput] = useState<CodeAgentDependencyPreviewInput | null>(null);
  const q = useEnvironmentQuery(
    input ? codeAgentDependencyPreview({ environmentId: env, input }) : null,
    m,
  );
  const sourceCandidates = requests.flatMap((r) => {
    if (r.id === request.id) return [];
    const latest = r.decisions[0]?.version;
    const result = r.outcomes.find((o) => o.routeVersion === latest)?.result;
    return result?.outcome === "candidate" &&
      result.candidate.repositoryId === repoId &&
      result.candidate.repositoryVersion === repository?.version
      ? [{ id: r.id, label: r.requirement, sha: result.candidate.sha }]
      : [];
  });
  const start: CodeAgentDependencySource | null =
    mode === "branch" && startBranch.trim()
      ? { kind: "branch", branch: startBranch.trim() }
      : mode === "candidate" && sourceCandidates.some((r) => r.id === sourceRequest)
        ? { kind: "candidate", requestId: sourceRequest }
        : null;
  const useDependency = dependencySupported && !!repository && mode !== "current";
  const preview =
    useDependency &&
    input &&
    q.isSuccess &&
    !q.isPending &&
    q.data?.repositoryVersion === repository.version
      ? q.data
      : null;
  const selectClass = "h-9 w-full rounded-md border bg-background px-2 text-sm";
  const labelClass = "grid gap-1 text-sm";
  return (
    <form
      method="post"
      aria-label={gt`Confirm route`}
      onSubmit={(e) => {
        e.preventDefault();
        if (useDependency && (!preview || !start)) return;
        const data = new FormData(e.currentTarget);
        onConfirm({
          action: "select-route",
          commandId: CommandId.make(randomUUID()),
          requestId: request.id,
          expectedVersion: chosen?.version ?? 0,
          route,
          repositoryId: repoId || null,
          note: String(data.get("note") ?? "").trim(),
          ...(useDependency && preview && start
            ? { dependency: { start, targetBranch, fingerprint: preview.fingerprint } }
            : {}),
        });
      }}
    >
      <fieldset disabled={disabled} className="space-y-3">
        <legend className="text-sm font-medium">
          <T>Route choice</T>
        </legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
          {(["simple", "full"] as const).map((value) => (
            <label key={value} className="flex items-center gap-2 py-1">
              <input
                type="radio"
                name="route"
                value={value}
                checked={route === value}
                onChange={() => setRoute(value)}
              />
              {value === "simple" ? gt`Simple route` : gt`Full route`}
            </label>
          ))}
        </div>
        <label className={labelClass}>
          <span>
            <T>Repository for this requirement</T>
          </span>
          <select
            className={selectClass}
            name="repository"
            required={route === "simple"}
            value={repoId}
            onChange={(e) => {
              setRepoId(e.target.value);
              setMode("current");
              setStartBranch("");
              setSourceRequest("");
              setTarget(null);
              setInput(null);
            }}
          >
            <option value="">
              <T>Select repository</T>
            </option>
            {repositories.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
        {dependencySupported && repository && (
          <>
            <label className={labelClass}>
              <span>
                <T>Development starting point</T>
              </span>
              <select
                className={selectClass}
                value={mode}
                onChange={(e) => {
                  const choice = e.target.value;
                  setMode(
                    choice === "branch"
                      ? "branch"
                      : choice === "candidate"
                        ? "candidate"
                        : "current",
                  );
                  setInput(null);
                }}
              >
                <option value="current">{gt`Registered base branch`}</option>
                <option value="branch">{gt`Choose a branch`}</option>
                <option value="candidate">{gt`Candidate from another request`}</option>
              </select>
            </label>
            {useDependency && (
              <fieldset className="space-y-2 rounded border p-3">
                <legend>
                  <T>Dependency baseline preview</T>
                </legend>
                {mode === "branch" ? (
                  <label className={labelClass}>
                    <span>
                      <T>Starting branch</T>
                    </span>
                    <Input
                      required
                      maxLength={255}
                      spellCheck={false}
                      value={startBranch}
                      onChange={(e) => {
                        setStartBranch(e.target.value);
                        setInput(null);
                      }}
                    />
                  </label>
                ) : (
                  <label className={labelClass}>
                    <span>
                      <T>Candidate from another request</T>
                    </span>
                    <select
                      className={selectClass}
                      required
                      value={sourceRequest}
                      onChange={(e) => {
                        setSourceRequest(e.target.value);
                        setInput(null);
                      }}
                    >
                      <option value="">{gt`Select a candidate`}</option>
                      {sourceCandidates.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.label} · {r.sha.slice(0, 12)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label className={labelClass}>
                  <span>
                    <T>Pull request target</T>
                  </span>
                  <Input
                    required
                    maxLength={255}
                    spellCheck={false}
                    value={target ?? repository.baseBranch}
                    onChange={(e) => {
                      setTarget(e.target.value);
                      setInput(null);
                    }}
                  />
                </label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!start || !targetBranch || q.isPending}
                  onClick={() => {
                    if (!start) return;
                    if (input) q.refresh();
                    else
                      setInput({
                        requestId: request.id,
                        expectedVersion: chosen?.version ?? 0,
                        repositoryId: repoId,
                        start,
                        targetBranch,
                      });
                  }}
                >
                  <T>Preview dependency changes</T>
                </Button>
                {q.isPending && (
                  <p role="status">
                    <T>Loading…</T>
                  </p>
                )}
                {q.error && <p role="alert">{q.error}</p>}
                {preview && <DependencyDiff preview={preview} />}
              </fieldset>
            )}
          </>
        )}
        <label className={labelClass}>
          <span>
            <T>Scope or clarification</T>
          </span>
          <Textarea
            name="note"
            maxLength={2000}
            rows={2}
            defaultValue={chosen?.note}
            required={!!request.recommendation?.question}
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={useDependency && !preview}>
            {useDependency ? <T>Confirm route and dependency changes</T> : <T>Confirm route</T>}
          </Button>
          {chosen && (
            <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
              <T>Cancel</T>
            </Button>
          )}
        </div>
      </fieldset>
    </form>
  );
}
