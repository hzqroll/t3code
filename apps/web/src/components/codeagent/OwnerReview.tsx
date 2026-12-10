import { RoleTasks } from "./RoleTasks";
import { DevelopmentWorkbench } from "./DevelopmentWorkbench";
import { KnowledgeBrowser } from "./KnowledgeWorkbench";
import { useAtomValue } from "@effect/atom-react";
import { randomUUID } from "~/lib/utils";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  CommandId,
  type EnvironmentId,
  type CodeAgentRevision,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import {
  codeAgentClaim,
  codeAgentDecide,
  codeAgentInvite,
  codeAgentReview,
  codeAgentRevise,
  codeAgentUnpair,
} from "../../state/codeAgent";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

function Decision({ revision }: { revision: CodeAgentRevision }) {
  const receipt = revision.receipt;
  if (!receipt) return null;
  return (
    <p className="text-sm" role="status">
      {receipt.decision === "approve" ? <T>Approved</T> : <T>Returned for revision</T>}
      {receipt.note && <span className="ml-2 whitespace-pre-wrap">{receipt.note}</span>}
    </p>
  );
}

function Artifact({
  env,
  revision,
  enabled,
  refresh,
}: {
  env: EnvironmentId;
  revision: CodeAgentRevision;
  enabled: boolean;
  refresh: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const decide = useAtomCommand(codeAgentDecide);
  const revise = useAtomCommand(codeAgentRevise);
  const [draft, setDraft] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const last = useRef<{ key: string; id: CommandId } | null>(null);
  const submit = async (action: "approve" | "return" | "revise") => {
    if (pending) return;
    const ref = { revision: revision.revision, bodyHash: revision.bodyHash };
    const key = JSON.stringify([ref, action, action === "revise" ? draft : note]);
    if (last.current?.key !== key) last.current = { key, id: CommandId.make(randomUUID()) };
    const commandId = last.current.id;
    setPending(true);
    setError(null);
    const task =
      action === "revise"
        ? revise({
            environmentId: env,
            input: { ...ref, commandId, body: (draft ?? "").trim() },
          })
        : decide({
            environmentId: env,
            input: { ...ref, commandId, decision: action, note },
          });
    await task
      .then((result) => {
        if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
        else {
          setDraft(null);
          refresh();
        }
      })
      .finally(() => setPending(false));
  };
  const expired = useDeadlinePassed(revision.expiresAt);
  return (
    <>
      <p className="text-xs text-muted-foreground">
        <T>Revision</T> {revision.revision} · <T>Expires</T>{" "}
        <time dateTime={new Date(revision.expiresAt).toISOString()}>
          {new Date(revision.expiresAt).toLocaleString()}
        </time>
      </p>
      {draft === null ? (
        <p className="whitespace-pre-wrap rounded-lg border p-4 text-sm">{revision.body}</p>
      ) : (
        <Textarea
          aria-label={gt`Artifact text`}
          rows={6}
          maxLength={32768}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      )}
      <Decision revision={revision} />
      {expired && !revision.receipt && (
        <p role="status">
          <T>This revision has expired.</T>
        </p>
      )}
      {!revision.receipt && !expired && draft === null && enabled && (
        <Input
          aria-label={gt`Decision note`}
          placeholder={gt`Decision note`}
          maxLength={2000}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      )}
      {enabled && (
        <div className="flex flex-wrap gap-2">
          {draft === null ? (
            <>
              {!revision.receipt && !expired && (
                <>
                  <Button size="sm" disabled={pending} onClick={() => void submit("approve")}>
                    <T>Approve</T>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => void submit("return")}
                  >
                    <T>Return for revision</T>
                  </Button>
                </>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => setDraft(revision.body)}
              >
                <T>Edit revision</T>
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                disabled={pending || !draft.trim()}
                onClick={() => void submit("revise")}
              >
                <T>Save revision</T>
              </Button>
              <Button size="sm" variant="outline" disabled={pending} onClick={() => setDraft(null)}>
                <T>Cancel</T>
              </Button>
            </>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm">
          {error}
        </p>
      )}
    </>
  );
}

export function OwnerReview({
  env,
  stagesSupported,
  dependencySupported = false,
  acceptanceSupported = false,
  developmentSupported = false,
  captureSupported = false,
  knowledgeSupported = false,
  knowledgeBrowseSupported = false,
}: {
  env: EnvironmentId;
  stagesSupported: boolean;
  dependencySupported?: boolean;
  acceptanceSupported?: boolean;
  developmentSupported?: boolean;
  captureSupported?: boolean;
  knowledgeSupported?: boolean;
  knowledgeBrowseSupported?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(codeAgentReview({ environmentId: env, input: {} }), m);
  const claim = useAtomCommand(codeAgentClaim, { reportFailure: false });
  const invite = useAtomCommand(codeAgentInvite);
  const unpair = useAtomCommand(codeAgentUnpair);
  const writable = useAtomValue(codeAgentDecide.permissionAtom(env));
  const canReadFiles = useEnvironmentScope(
    knowledgeBrowseSupported ? env : null,
    AuthFilesystemReadScope,
  );
  const [code, setCode] = useState("");
  const [invitation, setInvitation] = useState<{ code: string; expiresAt: number } | null>(null);
  const invitationExpired = useDeadlinePassed(invitation?.expiresAt ?? null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const run = async <A, E>(
    task: () => Promise<AtomCommandResult<A, E>>,
    success: (value: A) => void,
  ) => {
    if (pending) return;
    setError(null);
    setPending(true);
    await task()
      .then((result) => {
        if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
        else {
          success(result.value);
          query.refresh();
        }
      })
      .finally(() => setPending(false));
  };
  const model = query.isSuccess ? query.data : null;
  const ownerReview = (
    <section className="mt-8 space-y-4 border-t pt-6" aria-label={gt`Owner review`}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">
          <T>Owner review</T>
        </h2>
        <Button size="sm" variant="ghost" onClick={query.refresh}>
          <T>Refresh</T>
        </Button>
      </div>
      {model?.paired === false &&
        (writable ? (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void run(
                () => claim({ environmentId: env, input: { code: code.trim() } }),
                () => setCode(""),
              );
            }}
          >
            <p className="text-sm">
              <T>
                Get a one-time code from a paired workbench. For the first device, run this command
                on the host.
              </T>
            </p>
            <code className="block select-all text-sm">t3 codeagent pair-owner</code>
            <label className="block space-y-1 text-sm">
              <span>
                <T>Owner pairing code</T>
              </span>
              <Input
                type="password"
                autoComplete="off"
                maxLength={128}
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </label>
            <Button size="sm" type="submit" disabled={pending || !code.trim()}>
              <T>Pair this device</T>
            </Button>
          </form>
        ) : (
          <p role="status">
            <T>This host session has read-only access.</T>
          </p>
        ))}
      {model?.paired && (
        <>
          {developmentSupported && (
            <DevelopmentWorkbench
              dependencySupported={dependencySupported}
              acceptanceSupported={acceptanceSupported}
              captureSupported={captureSupported}
              knowledgeSupported={knowledgeSupported}
              env={env}
              writable={writable}
            />
          )}
          <Artifact
            key={model.current.revision}
            env={env}
            revision={model.current}
            enabled={writable}
            refresh={query.refresh}
          />
          {stagesSupported && <RoleTasks env={env} revision={model.current} />}
          {model.previous.length > 0 && (
            <details>
              <summary className="cursor-pointer text-sm">
                <T>Previous revisions</T>
              </summary>
              {model.previous.map((rev) => (
                <div key={rev.revision} className="mt-2 space-y-1 border-l pl-3">
                  <p className="text-xs">
                    <T>Revision</T> {rev.revision}
                  </p>
                  <p className="whitespace-pre-wrap text-sm">{rev.body}</p>
                  <Decision revision={rev} />
                </div>
              ))}
            </details>
          )}
          {writable && (
            <div className="flex flex-wrap gap-2 border-t pt-4">
              <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() =>
                  void run(() => invite({ environmentId: env, input: {} }), setInvitation)
                }
              >
                <T>Pair another device</T>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() =>
                  void run(
                    () => unpair({ environmentId: env, input: {} }),
                    () => setInvitation(null),
                  )
                }
              >
                <T>Unpair this device</T>
              </Button>
            </div>
          )}
          {invitation && !invitationExpired && (
            <output
              className="block select-all break-all font-mono text-sm"
              aria-label={gt`Owner pairing code`}
            >
              {invitation.code}
            </output>
          )}
        </>
      )}
      {(error || query.error) && (
        <p role="alert" className="text-sm">
          {error ?? query.error}
        </p>
      )}
    </section>
  );
  return (
    <>
      {knowledgeBrowseSupported && canReadFiles && model?.paired === false && (
        <div className="mt-6">
          <KnowledgeBrowser env={env} />
        </div>
      )}
      {ownerReview}
    </>
  );
}
