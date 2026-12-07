import { useAtomValue } from "@effect/atom-react";
import {
  CommandId,
  type CodeAgentKnowledgeCommand,
  type CodeAgentKnowledgeContent,
  type CodeAgentKnowledgeRevision,
  type CodeAgentKnowledgeState,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg, T, useMessages } from "gt-react";
import { useId, useState } from "react";

import { randomUUID } from "~/lib/utils";
import { usePrimarySettings } from "../../hooks/useSettings";
import { codeAgentKnowledgeRead, codeAgentKnowledgeWrite } from "../../state/codeAgent";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { knowledgeCategoryLabels } from "./GovernanceAssetDraft";
import { KnowledgeCaptureDetails } from "./GovernanceWorkbench";

type VaultAction = CodeAgentKnowledgeCommand extends infer Action
  ? Action extends CodeAgentKnowledgeCommand
    ? Omit<Action, "projectId" | "commandId">
    : never
  : never;

const statusLabels = {
  "waiting-for-project-directory": msg("Waiting for a project directory"),
  ready: msg("Knowledge library is in sync"),
  unavailable: msg("Knowledge library is unavailable"),
  "pending-sync": msg("Knowledge changes are waiting to sync"),
} satisfies Record<CodeAgentKnowledgeState["status"], string>;

const revisionLabels = {
  new: msg("New card"),
  revision: msg("Edited card"),
  conflict: msg("Conflicting edit"),
} satisfies Record<CodeAgentKnowledgeRevision["kind"], string>;

const scopeLabels = { global: msg("General knowledge"), project: msg("Project knowledge") };

function cardTitle(body: string, key: string) {
  const firstLine = body.trimStart().split(/\r?\n/, 1)[0]?.trim() ?? "";
  const heading = /^#{1,6}(?:[ \t]+(.*))?$/.exec(firstLine);
  return (heading ? heading[1]?.replace(/[ \t]+#+$/, "").trim() : firstLine) || key;
}

export function KnowledgeDirectoryInput({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const helpId = useId();
  return (
    <div className="space-y-1 text-sm">
      <label className="grid gap-1">
        <span>
          <T>Knowledge library path (optional)</T>
        </span>
        <Input
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
          autoCapitalize="none"
          spellCheck={false}
          maxLength={4096}
          aria-describedby={helpId}
          disabled={disabled}
        />
      </label>
      <p id={helpId} className="text-xs text-muted-foreground">
        <T>Enter an absolute path on the host, or leave it blank to use the project directory.</T>
      </p>
    </div>
  );
}

function ChangeDirectory({
  configuredPath,
  disabled,
  run,
}: {
  configuredPath: string | null;
  disabled: boolean;
  run: (action: VaultAction) => void;
}) {
  const [path, setPath] = useState(configuredPath ?? "");
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        run({ action: "configure", path: path.trim() || null });
      }}
    >
      <KnowledgeDirectoryInput value={path} onChange={setPath} disabled={disabled} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="outline" size="sm" disabled={disabled}>
          <T>Save knowledge library path</T>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled || (!configuredPath && !path.trim())}
          onClick={() => {
            setPath("");
            if (configuredPath) run({ action: "configure", path: null });
          }}
        >
          <T>Use project directory</T>
        </Button>
      </div>
    </form>
  );
}

function KnowledgeContent({
  content,
  requiredCommit,
}: {
  content: CodeAgentKnowledgeContent;
  requiredCommit: string | null;
}) {
  const m = useMessages();
  return (
    <>
      {content.capture && <p>{m(knowledgeCategoryLabels[content.capture.category])}</p>}
      <p className="whitespace-pre-wrap break-words">{content.body}</p>
      <KnowledgeCaptureDetails content={content} />
      <dl className="space-y-2">
        <div>
          <dt className="font-medium">
            <T>Source</T>
          </dt>
          <dd className="whitespace-pre-wrap break-words">{content.source}</dd>
        </div>
        {requiredCommit && (
          <div>
            <dt className="font-medium">
              <T>Required commit</T>
            </dt>
            <dd className="break-all">
              <code>{requiredCommit}</code>
            </dd>
          </div>
        )}
      </dl>
    </>
  );
}

function PendingRevision({
  revision,
  writable,
  disabled,
  run,
}: {
  revision: CodeAgentKnowledgeRevision;
  writable: boolean;
  disabled: boolean;
  run: (action: VaultAction) => void;
}) {
  const m = useMessages();
  const decide = (decision: "approve" | "return") =>
    run({
      action: "decide-revision",
      revisionId: revision.id,
      contentHash: revision.contentHash,
      decision,
    });
  return (
    <details className="space-y-2 rounded-md border p-3">
      <summary className="cursor-pointer break-words font-medium">
        {m(revisionLabels[revision.kind])} · {m(scopeLabels[revision.scope])} · {revision.key}
      </summary>
      <p className="break-all text-xs">
        <code>{revision.path}</code>
      </p>
      <div className={revision.approved ? "grid gap-3 sm:grid-cols-2" : "space-y-3"}>
        {revision.approved && (
          <div className="min-w-0 space-y-2 rounded-md border p-3">
            <h5 className="font-medium">
              <T>Approved version</T> {revision.approved.version}
            </h5>
            <KnowledgeContent {...revision.approved} />
          </div>
        )}
        <div className="min-w-0 space-y-2 rounded-md border p-3">
          <h5 className="font-medium">
            <T>Proposed file content</T>
          </h5>
          <KnowledgeContent content={revision.content} requiredCommit={revision.requiredCommit} />
        </div>
      </div>
      {writable && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={disabled} onClick={() => decide("approve")}>
            <T>Approve knowledge revision</T>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => decide("return")}
          >
            <T>Return for revision</T>
          </Button>
        </div>
      )}
    </details>
  );
}

export function KnowledgeWorkbench({
  env,
  projectId,
  writable,
}: {
  env: EnvironmentId;
  projectId: string;
  writable: boolean;
}) {
  const m = useMessages();
  const title = useId();
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  const query = useEnvironmentQuery(
    codeAgentKnowledgeRead({ environmentId: env, input: { projectId } }),
    m,
  );
  const permitted = useAtomValue(codeAgentKnowledgeWrite.permissionAtom(env));
  const send = useAtomCommand(codeAgentKnowledgeWrite, { reportFailure: false });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const canWrite = writable && permitted;
  const state = query.data;
  const lastSync = state?.lastSyncedAt != null ? new Date(state.lastSyncedAt).toISOString() : null;
  const run = async (action: VaultAction) => {
    if (!canWrite || pending) return;
    setPending(true);
    setError(null);
    const result = await send({
      environmentId: env,
      input: { ...action, projectId, commandId: CommandId.make(randomUUID()) },
    });
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
    query.refresh();
    setPending(false);
  };

  return (
    <section aria-labelledby={title} className="space-y-4 rounded-lg border p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 id={title} className="font-medium">
          <T>Knowledge library</T>
        </h4>
        {canWrite ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => void run({ action: "sync" })}
          >
            <T>Sync knowledge library</T>
          </Button>
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={query.refresh}>
            <T>Refresh</T>
          </Button>
        )}
      </div>
      {(error ?? query.error) && <p role="alert">{error ?? query.error}</p>}
      {state ? (
        <>
          <p role="status">{m(statusLabels[state.status])}</p>
          {state.detail && <p className="break-words">{state.detail}</p>}
          <dl className="space-y-2">
            {state.rootPath && (
              <div>
                <dt className="font-medium">
                  <T>Knowledge library root</T>
                </dt>
                <dd className="break-all">
                  <code>{state.rootPath}</code>
                </dd>
              </div>
            )}
            {state.configuredPath && state.configuredPath !== state.rootPath && (
              <div>
                <dt className="font-medium">
                  <T>Configured path</T>
                </dt>
                <dd className="break-all">
                  <code>{state.configuredPath}</code>
                </dd>
              </div>
            )}
            {!state.configuredPath && (
              <div>
                <dt className="sr-only">
                  <T>Knowledge library location</T>
                </dt>
                <dd>
                  <T>Using the project directory</T>
                </dd>
              </div>
            )}
            {lastSync && (
              <div>
                <dt className="font-medium">
                  <T>Last synced</T>
                </dt>
                <dd>
                  <time dateTime={lastSync}>{formatDateTimeTimestamp(lastSync, format)}</time>
                </dd>
              </div>
            )}
          </dl>
          {canWrite && (
            <ChangeDirectory
              key={state.configuredPath ?? ""}
              configuredPath={state.configuredPath}
              disabled={pending}
              run={run}
            />
          )}
          {state.status !== "unavailable" && state.bindingCandidates.length > 0 && (
            <div className="space-y-2">
              {state.bindingCandidates.length > 1 && (
                <h5 className="font-medium">
                  <T>Multiple knowledge projects match this project</T>
                </h5>
              )}
              <ul className="space-y-2">
                {state.bindingCandidates.map((candidate) => (
                  <li
                    key={candidate.projectId}
                    className="flex flex-wrap items-center justify-between gap-2 border-s-2 ps-3"
                  >
                    <div className="min-w-0">
                      <p className="break-words">{candidate.name}</p>
                      <code className="break-all text-xs">{candidate.path}</code>
                    </div>
                    {canWrite && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={pending}
                        onClick={() =>
                          void run({
                            action: "bind-project",
                            knowledgeProjectId: candidate.projectId,
                          })
                        }
                      >
                        <T>Bind knowledge project</T>
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {state.revisions.length > 0 && (
            <div className="space-y-2">
              <h5 className="font-medium">
                <T>Knowledge revisions to review</T>
              </h5>
              {state.revisions.map((revision) => (
                <PendingRevision
                  key={revision.id}
                  revision={revision}
                  writable={canWrite}
                  disabled={pending}
                  run={run}
                />
              ))}
            </div>
          )}
          <div className="space-y-2">
            <h5 className="font-medium">
              <T>Available knowledge</T>
            </h5>
            {state.available.length === 0 && (
              <p>
                <T>No approved knowledge is available for this project.</T>
              </p>
            )}
            {state.available.map((card) => {
              const title = cardTitle(card.content.body, card.key);
              return (
                <details key={`${card.scope}/${card.key}`} className="space-y-2 border-s-2 ps-3">
                  <summary className="cursor-pointer">
                    <span className="inline-block max-w-[calc(100%-1.25rem)] truncate align-top font-medium">
                      {title}
                    </span>
                    <span className="block break-words ps-4 text-xs text-muted-foreground">
                      {m(scopeLabels[card.scope])} · {card.key} · <T>Version</T> {card.version}
                    </span>
                  </summary>
                  {card.path && (
                    <p className="break-all text-xs">
                      <code>{card.path}</code>
                    </p>
                  )}
                  <KnowledgeContent {...card} />
                </details>
              );
            })}
          </div>
        </>
      ) : (
        !query.error && (
          <p role="status">
            <T>Loading…</T>
          </p>
        )
      )}
    </section>
  );
}
