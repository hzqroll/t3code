import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { CODE_AGENT_PROTOCOL_VERSION } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { isElectron } from "../../env";
import { usePrimarySettings } from "../../hooks/useSettings";
import { codeAgentStatus } from "../../state/codeAgent";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { OwnerReview } from "./OwnerReview";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";

export function HostStatus({
  host,
  supported,
  reviewSupported = false,
  stagesSupported = false,
  dependencySupported = false,
  acceptanceSupported = false,
  developmentSupported = false,
  captureSupported = false,
  knowledgeSupported = false,
  knowledgeBrowseSupported = false,
}: {
  host: Pick<EnvironmentPresentation, "environmentId" | "label" | "connection">;
  supported: boolean | null;
  reviewSupported?: boolean;
  stagesSupported?: boolean;
  dependencySupported?: boolean;
  acceptanceSupported?: boolean;
  developmentSupported?: boolean;
  captureSupported?: boolean;
  knowledgeSupported?: boolean;
  knowledgeBrowseSupported?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const query = useEnvironmentQuery(
    supported ? codeAgentStatus({ environmentId: host.environmentId, input: {} }) : null,
    m,
  );
  const live = host.connection.phase === "connected";
  const answer = live && supported && query.isSuccess && !query.isPending ? query.data : null;
  let message = connectionStatusText(host.connection, m);
  if (live) {
    if (supported === false) message = gt`This host does not support codeAgent.`;
    else if (query.error) message = query.error;
    else if (!answer) message = gt`Reading host status…`;
    else if (answer.environmentId !== host.environmentId)
      message = gt`The responding host has a different environment ID.`;
    else if (answer.protocolVersion !== CODE_AGENT_PROTOCOL_VERSION)
      message = gt`Incompatible codeAgent protocol.`;
  } else if (host.connection.phase === "available") {
    message = gt`Disconnected`;
  }
  const updated = query.dataUpdatedAt > 0 ? new Date(query.dataUpdatedAt).toISOString() : null;
  return (
    <>
      <section className="space-y-4" aria-label={gt`Host status`}>
        <h2 className="text-lg font-semibold">{host.label}</h2>
        <p role="status" className="text-sm">
          {message}
        </p>
        {answer && (
          <dl className="grid gap-4 rounded-lg border p-4 sm:grid-cols-[minmax(0,2fr)_1fr]">
            <div>
              <dt className="text-sm text-muted-foreground">
                <T>Environment ID</T>
              </dt>
              <dd className="mt-1 break-all font-mono text-sm">{answer.environmentId}</dd>
            </div>
            <div>
              <dt className="text-sm text-muted-foreground">
                <T>Protocol version</T>
              </dt>
              <dd className="mt-1 font-mono text-sm">{answer.protocolVersion}</dd>
            </div>
          </dl>
        )}
        {updated && (
          <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
            <span>
              <T>Last response</T>
            </span>
            <time dateTime={updated}>{formatDateTimeTimestamp(updated, timestampFormat)}</time>
          </div>
        )}
        {live && supported && query.error && (
          <Button variant="outline" size="sm" onClick={query.refresh}>
            <T>Retry</T>
          </Button>
        )}
      </section>
      {reviewSupported &&
        answer?.environmentId === host.environmentId &&
        answer.protocolVersion === CODE_AGENT_PROTOCOL_VERSION && (
          <OwnerReview
            key={host.environmentId}
            env={host.environmentId}
            stagesSupported={stagesSupported}
            dependencySupported={dependencySupported}
            acceptanceSupported={acceptanceSupported}
            developmentSupported={developmentSupported}
            captureSupported={captureSupported}
            knowledgeSupported={knowledgeSupported}
            knowledgeBrowseSupported={knowledgeBrowseSupported}
          />
        )}
    </>
  );
}

export function CodeAgentWorkbench() {
  const gt = useGT();
  const navigate = useNavigate();
  const { env } = useSearch({ from: "/_chat/codeagent" });
  const { environments, isReady } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const host = env
    ? environments.find((item) => item.environmentId === env)
    : (environments.find((item) => item.environmentId === primary) ?? environments[0]);
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <h1 className="min-w-0 flex-1 truncate font-medium">
          <T>codeAgent workbench</T>
        </h1>
        {(environments.length > 1 || (!host && environments.length > 0)) && (
          <div className="[-webkit-app-region:no-drag]">
            <Select
              value={host?.environmentId ?? null}
              onValueChange={(value) => {
                if (value) void navigate({ to: "/codeagent", search: { env: value } });
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt({ context: "a T3 Code server to pick" })`Environment`}
              >
                <SelectValue>{host?.label}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {environments.map((item) => (
                  <SelectItem key={item.environmentId} value={item.environmentId}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        )}
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto w-full max-w-3xl px-5 py-8">
          {host ? (
            <HostStatus
              key={host.environmentId}
              host={host}
              supported={
                host.serverConfig === null
                  ? null
                  : host.serverConfig.environment.capabilities.codeAgentStatus === true
              }
              stagesSupported={host.serverConfig?.environment.capabilities.codeAgentStages === true}
              dependencySupported={
                host.serverConfig?.environment.capabilities.codeAgentDependencyPreview === true
              }
              acceptanceSupported={
                host.serverConfig?.environment.capabilities.codeAgentAcceptance === true
              }
              developmentSupported={
                host.serverConfig?.environment.capabilities.codeAgentDevelopment === true
              }
              captureSupported={
                host.serverConfig?.environment.capabilities.codeAgentCapture === true
              }
              knowledgeSupported={
                host.serverConfig?.environment.capabilities.codeAgentKnowledge === true
              }
              knowledgeBrowseSupported={
                host.serverConfig?.environment.capabilities.codeAgentKnowledgeBrowse === true
              }
              reviewSupported={host.serverConfig?.environment.capabilities.codeAgentReview === true}
            />
          ) : (
            <p role="status">{isReady ? <T>No environment connected</T> : <T>Connecting...</T>}</p>
          )}
        </div>
      </div>
    </SidebarInset>
  );
}
