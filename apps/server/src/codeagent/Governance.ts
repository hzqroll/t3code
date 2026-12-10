import * as Clock from "effect/Clock";
import {
  CodeAgentCandidate,
  CodeAgentGovernanceCommand,
  CodeAgentKnowledgeCategoriesByScope,
  type CodeAgentKnowledgeCategory,
  CodeAgentRequestError,
  CodeAgentValidationCriterion,
  CodeAgentValidationReceipt,
  GovernanceAssetContent,
  type CodeAgentGovernanceQuery,
  type CodeAgentGovernanceState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";
import { CandidateValidation } from "./CandidateValidation.ts";
import { Database } from "./Database.ts";
import { Review } from "./Review.ts";
import { captureAssetSnapshot, conflict, visibleGovernanceAssets } from "./GovernanceBaseline.ts";
import { knowledgeProjectBinding } from "./KnowledgeVaultScope.ts";
import {
  captureDocumentExcerpt,
  documentParent,
  documentRecord,
  evidenceLinks,
} from "./KnowledgeCaptureEvidence.ts";
import { syncKnowledgeVault } from "./KnowledgeVault.ts";

type State = CodeAgentGovernanceState;
type Document = State["documents"][number];
type Proposal = State["proposals"][number];
type AssetRow = Omit<Proposal, "content" | "historicalScope"> & {
  content: string;
  storageScope: string;
  knowledgeProject: string | null;
};
type Command = CodeAgentGovernanceCommand;
type Query = CodeAgentGovernanceQuery;
type Adoption = Extract<Command, { action: "record-use" | "run-case" }>;
const decodeContent = Schema.decodeUnknownEffect(Schema.fromJsonString(GovernanceAssetContent));
const decodeReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeAgentValidationReceipt));
const decodeCandidate = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ outcome: Schema.Literal("candidate"), candidate: CodeAgentCandidate }),
  ),
);
const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(CodeAgentGovernanceCommand));
const encodeContent = Schema.encodeSync(Schema.fromJsonString(GovernanceAssetContent));
const encodeCriterion = Schema.encodeSync(Schema.fromJsonString(CodeAgentValidationCriterion));
const encodeIdentity = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Int, Schema.Null]))),
);
const isBusinessError = Schema.is(CodeAgentRequestError);
const protect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((error) =>
      isBusinessError(error)
        ? error
        : new CodeAgentRequestError({
            reason: "storage-unavailable",
            message: "The versioned review or its evidence could not be read.",
          }),
    ),
  );
function cites(body: string, token: string) {
  let offset = 0;
  while (offset < body.length) {
    const at = body.indexOf(token, offset);
    if (at === -1) return false;
    offset = at + token.length;
    if (!/[\w/@-]/u.test(body[at - 1] ?? "") && !/[\w@/-]/u.test(body[offset] ?? "")) return true;
  }
  return false;
}
const make = Effect.gen(function* () {
  const db = yield* Database;
  const review = yield* Review;
  const validation = yield* CandidateValidation;
  const vcs = yield* VcsProcess;
  const digester = yield* Digest.Digest;
  const hash = (body: string) =>
    digester.digest(Digest.sha256, new TextEncoder().encode(body)).pipe(Effect.map(Hex.encode));
  const documents = db<Document>`SELECT stage,revision,body_hash AS bodyHash,body,parent_requirement AS parentRequirement,
    decision,note FROM governance_document`;
  const proposals = db<AssetRow>`SELECT a.id, CASE a.project_scope WHEN '' THEN 'global' ELSE 'project' END AS scope,
    a.project_scope AS storageScope,a.knowledge_project_id AS knowledgeProject,
    a.asset_key AS key,a.base_version AS baseVersion,a.content,
    a.content_hash AS contentHash,a.required_commit AS requiredCommit,a.decision,a.note,a.version,a.status FROM governance_asset a`;
  const route = Effect.fnUntraced(function* (q: Query, current: boolean) {
    const [r] = yield* db<{
      projectId: string;
      route: string;
      latest: number;
    }>`SELECT p.project_id AS projectId,r.route,
      (SELECT MAX(v.version) FROM development_route v WHERE v.request_id=p.id) AS latest
      FROM development_request p JOIN development_route r ON p.id=r.request_id WHERE p.id=${q.requestId} AND r.version=${q.routeVersion}`;
    if (!r || (current && r.latest !== q.routeVersion))
      return yield* conflict("Refresh the requirement and select its current route revision.");
    return r;
  });
  const history = (q: Query) =>
    db<Document>`${documents} WHERE request_id=${q.requestId} AND route_version=${q.routeVersion} ORDER BY stage,revision DESC`;
  const latest = (scope: string, key: string) =>
    db<AssetRow>`${proposals} WHERE project_scope=${scope} AND asset_key=${key} AND version IS NOT NULL ORDER BY version DESC LIMIT 1`;
  const generation = Effect.fnUntraced(function* (q: Query) {
    const [r] = yield* db<{
      n: number;
    }>`SELECT COALESCE(MAX(generation),0) AS n FROM governance_snapshot WHERE request_id=${q.requestId} AND route_version=${q.routeVersion}`;
    return r!.n;
  });
  const prerequisite = Effect.fnUntraced(function* (
    candidate: CodeAgentCandidate,
    requiredCommit: string | null,
  ) {
    if (!requiredCommit || requiredCommit === candidate.sha) return "applicable" as const;
    const result = yield* vcs
      .run({
        command: "git",
        cwd: candidate.worktree,
        args: ["merge-base", "--is-ancestor", requiredCommit, candidate.sha],
        allowNonZeroExit: true,
        operation: "Governance.assetPrerequisite",
      })
      .pipe(Effect.option);
    if (result._tag === "None") return "unknown" as const;
    return result.value.exitCode === 0 ? ("applicable" as const) : ("missing-commit" as const);
  });
  const preview = Effect.fnUntraced(function* (
    q: Query,
    current: number,
    snapshot: State["snapshot"],
    rows: ReadonlyArray<AssetRow>,
  ) {
    const authors = yield* db<{
      result: string;
    }>`SELECT result FROM development_attempt WHERE request_id=${q.requestId} AND route_version=${q.routeVersion} AND kind='author' AND json_extract(result,'$.outcome')='candidate' ORDER BY rowid DESC`;
    const candidates = yield* Effect.forEach(authors, (a) =>
      decodeCandidate(a.result).pipe(Effect.map((o) => o.candidate)),
    );
    const candidate = q.candidateSha
      ? candidates.find((c) => c.sha === q.candidateSha)
      : candidates[0];
    const applicability: Array<State["applicability"][number]> = [];
    if (candidate) {
      const byCommit = new Map<string, "applicable" | "missing-commit" | "unknown">();
      const byProposal = new Map(rows.map((r) => [r.id, r]));
      for (const entry of snapshot.filter((s) => s.generation === current)) {
        const asset = byProposal.get(entry.proposalId);
        if (!asset) continue;
        const requiredCommit = asset.requiredCommit;
        let status: State["applicability"][number]["status"] = "quarantined";
        if (entry.status === "active") {
          status =
            byCommit.get(requiredCommit ?? "") ?? (yield* prerequisite(candidate, requiredCommit));
          byCommit.set(requiredCommit ?? "", status);
        }
        applicability.push({ proposalId: entry.proposalId, requiredCommit, status });
      }
    }
    return {
      candidates: candidates.map((c) => ({ sha: c.sha, repositoryId: c.repositoryId })),
      checkedCandidateSha: candidate?.sha ?? null,
      applicability,
    };
  });
  const read = Effect.fn("Governance.read")(
    function* (s: AuthenticatedSession, q: Query) {
      yield* review.authorize(s);
      const { projectId } = yield* route(q, false);
      const { scope, knowledgeId } = yield* knowledgeProjectBinding(db, projectId);
      const rows =
        yield* db<AssetRow>`${proposals} WHERE ${visibleGovernanceAssets(db, projectId, scope)}
        OR EXISTS(SELECT 1 FROM governance_snapshot_entry e WHERE e.request_id=${q.requestId}
          AND e.route_version=${q.routeVersion} AND e.proposal_id=a.id) ORDER BY a.rowid DESC`;
      const comparisons = yield* db<{
        proposalId: string;
        receiptId: string;
        expected: number;
        rationale: string;
        prior: number;
        next: number;
        streak: number;
      }>`SELECT c.proposal_id AS proposalId,c.receipt_id AS receiptId,
      c.expected,c.rationale,c.old_ready AS prior,c.new_ready AS next,c.streak FROM governance_comparison c JOIN governance_asset a ON a.id=c.proposal_id
      WHERE a.project_scope IN ('',${projectId}) ORDER BY c.rowid`;
      const current = yield* generation(q);
      const snapshot = yield* db<
        State["snapshot"][number]
      >`SELECT e.generation,CASE a.project_scope WHEN '' THEN 'global' ELSE 'project' END AS scope,a.asset_key AS key,a.version,a.id AS proposalId,CASE WHEN EXISTS(SELECT 1 FROM governance_asset unsafe WHERE unsafe.project_scope=a.project_scope AND unsafe.asset_key=a.asset_key AND unsafe.version>=a.version AND unsafe.status='quarantined') THEN 'quarantined' ELSE a.status END AS status FROM governance_snapshot_entry e JOIN governance_asset a ON a.id=e.proposal_id WHERE e.request_id=${q.requestId} AND e.route_version=${q.routeVersion} ORDER BY e.generation,a.asset_key`;
      const links = yield* evidenceLinks(db, q.requestId, documentParent(q.routeVersion));
      return {
        documents: (yield* history(q)).map((doc) => ({
          ...doc,
          captureDraftIds: links
            .filter((l) => l.record === documentRecord(doc.stage, doc.revision))
            .map((l) => l.draftId),
        })),
        questions: yield* db<
          State["questions"][number]
        >`SELECT q.id,q.stage,q.revision,d.body_hash AS bodyHash,q.question,q.answer FROM governance_question q JOIN governance_document d USING(request_id,route_version,stage,revision) WHERE q.request_id=${q.requestId} AND q.route_version=${q.routeVersion} ORDER BY q.rowid`,
        proposals: yield* Effect.forEach(
          rows,
          ({ storageScope, knowledgeProject, content: encoded, ...row }) =>
            decodeContent(encoded).pipe(
              Effect.map((content) => ({
                ...row,
                content,
                ...((storageScope !== "" &&
                  storageScope !== (content.kind === "knowledge" ? scope : projectId)) ||
                (content.kind === "knowledge" &&
                  storageScope !== "" &&
                  knowledgeProject !== knowledgeId)
                  ? { historicalScope: true as const }
                  : {}),
              })),
            ),
        ),
        ...(yield* preview(q, current, snapshot, rows)),
        generation: current,
        confirmations: yield* db<
          State["confirmations"][number]
        >`SELECT generation,note,owner FROM governance_snapshot WHERE request_id=${q.requestId} AND route_version=${q.routeVersion} ORDER BY generation`,
        snapshot,
        uses: yield* db<
          State["uses"][number]
        >`SELECT u.generation,CASE a.project_scope WHEN '' THEN 'global' ELSE 'project' END AS scope,a.asset_key AS key,a.version,u.candidate_sha AS candidateSha,u.citation,u.receipt_id AS receiptId,json_extract(c.receipt_json,'$.status') AS executionStatus,json_extract(c.receipt_json,'$.reason') AS reason FROM governance_use u JOIN governance_asset a ON a.id=u.proposal_id LEFT JOIN development_check c ON c.command_id=u.receipt_id WHERE u.request_id=${q.requestId} AND u.route_version=${q.routeVersion} ORDER BY u.rowid`,
        comparisons: comparisons.map((r) => ({
          proposalId: r.proposalId,
          receiptId: r.receiptId,
          expectedReady: !!r.expected,
          oldReady: !!r.prior,
          newReady: !!r.next,
          streak: r.streak,
          rationale: r.rationale,
        })),
      } satisfies State;
    },
    db.withTransaction,
    protect,
  );
  const documentCommand = Effect.fnUntraced(function* (
    s: AuthenticatedSession,
    c: Exclude<Extract<Command, { stage: Document["stage"] }>, { action: "capture-document" }>,
  ) {
    const { route: choice } = yield* route(c, true);
    if (choice !== "full") return yield* conflict("Document review belongs to a full route.");
    const versions = yield* history(c);
    const current = versions.find((v) => v.stage === c.stage);
    const requirement = versions.find((v) => v.stage === "requirement");
    if (c.stage === "design" && requirement?.decision !== "approve")
      return yield* conflict("Approve the requirement before drafting its technical design.");
    if (c.action === "revise-document") {
      if (
        (current?.revision ?? 0) !== c.expectedRevision ||
        (current && current.decision !== "return")
      )
        return yield* conflict(
          "Return the current revision before replacing its reviewed text. An approved baseline needs a new route revision.",
        );
      yield* db`INSERT INTO governance_document(request_id,route_version,stage,revision,parent_requirement,body,body_hash)
        VALUES(${c.requestId},${c.routeVersion},${c.stage},${c.expectedRevision + 1},${c.stage === "design" ? requirement!.revision : null},${c.body},${yield* hash(c.body)})`;
      return;
    }
    if (
      !current ||
      c.revision !== current.revision ||
      c.bodyHash !== current.bodyHash ||
      current.decision !== null
    )
      return yield* conflict("The document or its decision has changed.");
    const target = db`request_id=${c.requestId} AND route_version=${c.routeVersion} AND stage=${c.stage} AND revision=${c.revision}`;
    if (c.action === "raise-question") {
      const normalized = c.question.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
      yield* db`INSERT INTO governance_question(id,request_id,route_version,stage,revision,normalized,question) VALUES(${c.commandId},${c.requestId},${c.routeVersion},${c.stage},${c.revision},${normalized},${c.question})
        ON CONFLICT(request_id,route_version,stage,revision,normalized) DO NOTHING`;
    } else if (c.action === "answer-question") {
      const rows =
        yield* db`UPDATE governance_question SET answer=${c.answer},owner=${s.sessionId} WHERE ${target} AND id=${c.questionId} AND answer IS NULL RETURNING id`;
      if (!rows.length) return yield* conflict("The question is unavailable or already answered.");
    } else {
      if (c.decision === "return" && !c.note.trim())
        return yield* conflict("Describe the change requested in the revision.");
      if (
        c.decision === "approve" &&
        (yield* db`SELECT id FROM governance_question WHERE ${target} AND answer IS NULL LIMIT 1`)
          .length
      )
        return yield* conflict("Answer the open question before approving this revision.");
      yield* db`UPDATE governance_document SET decision=${c.decision},note=${c.note},owner=${s.sessionId} WHERE ${target}`;
    }
  });
  const receiptFor = Effect.fnUntraced(function* (project: string, id: string) {
    const [row] = yield* db<{
      receipt: string;
      attempt: string;
      round: number;
    }>`SELECT c.receipt_json AS receipt,c.attempt_id AS attempt,c.round FROM development_check c JOIN development_attempt a ON a.id=c.attempt_id JOIN development_request r ON r.id=a.request_id WHERE c.command_id=${id} AND c.receipt_json IS NOT NULL AND r.project_id=${project}`;
    if (!row) return yield* conflict("The execution receipt does not belong to this project.");
    return { ...row, receipt: yield* decodeReceipt(row.receipt) };
  });
  const proposalFor = Effect.fnUntraced(function* (
    project: string,
    knowledgeScope: string,
    id: string,
  ) {
    const [row] = yield* db<AssetRow>`${proposals} WHERE a.id=${id}
      AND ${visibleGovernanceAssets(db, project, knowledgeScope)}`;
    if (!row) return yield* conflict("The asset proposal is unavailable.");
    return row;
  });
  const validateCase = Effect.fnUntraced(function* (
    project: string,
    content: GovernanceAssetContent,
  ) {
    if (content.kind !== "case") return;
    const { receipt } = yield* receiptFor(project, content.trialReceiptId);
    if (
      receipt.status !== "recorded" ||
      encodeCriterion(receipt.criterion) !== encodeCriterion(content.criterion)
    )
      return yield* conflict("A passing execution of this exact case revision is required.");
  });
  const writeAsset = Effect.fnUntraced(function* (
    s: AuthenticatedSession,
    c: Extract<
      Command,
      {
        action:
          | "propose-asset"
          | "propose-knowledge"
          | "decide-asset"
          | "restore-asset"
          | "quarantine-case"
          | "compare-policy";
      }
    >,
    project: string,
  ) {
    const { scope: knowledgeScope, knowledgeId } = yield* knowledgeProjectBinding(db, project);
    if (c.action === "propose-asset" || c.action === "propose-knowledge") {
      const scope =
        c.scope === "global" ? "" : c.content.kind === "knowledge" ? knowledgeScope : project;
      if (c.scope === "global" && c.content.kind !== "knowledge")
        return yield* conflict("Executable cases and verification policies need a project.");
      const [base] = yield* latest(scope, c.key);
      const previous = base ? yield* decodeContent(base.content) : null;
      if (
        scope &&
        c.content.kind === "knowledge" &&
        previous?.kind === "knowledge" &&
        base?.knowledgeProject !== knowledgeId
      )
        return yield* conflict(
          "This identifier belongs to a different knowledge project. Choose a new identifier.",
        );
      if (c.baseVersion !== (base?.version ?? 0))
        return yield* conflict("Compare the latest published revision and rebase this proposal.");
      if (previous && previous.kind !== c.content.kind)
        return yield* conflict("An asset keeps its kind across revisions.");
      if (c.content.kind === "knowledge") {
        const categories: ReadonlyArray<CodeAgentKnowledgeCategory> =
          CodeAgentKnowledgeCategoriesByScope[c.scope];
        if (c.content.capture && !categories.includes(c.content.capture.category))
          return yield* conflict("Choose a knowledge category for this scope.");
        if (previous?.kind === "knowledge" && previous.capture && !c.content.capture)
          return yield* conflict("Keep the knowledge classification when revising this entry.");
      }
      const content = encodeContent(c.content);
      yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,required_commit,status,proposed_by,request_id,knowledge_project_id)
        VALUES(${c.commandId},${scope},${c.key},${c.baseVersion},${content},${yield* hash(encodeIdentity([scope, c.key, c.baseVersion, content, c.requiredCommit]))},${c.requiredCommit},'active',${s.sessionId},${c.requestId},${scope && c.content.kind === "knowledge" ? knowledgeId : null})`;
      return;
    }
    if (c.action === "restore-asset" || c.action === "quarantine-case") {
      const version = c.action === "restore-asset" ? c.version : c.expectedVersion;
      const sources =
        yield* db<AssetRow>`${proposals} WHERE a.asset_key=${c.key} AND a.version=${version}
        AND ${c.scope === "global" ? db`a.project_scope=''` : db`a.project_scope<>''`}
        AND ${visibleGovernanceAssets(db, project, knowledgeScope)}
        AND ${
          c.action === "quarantine-case"
            ? db`json_extract(a.content,'$.kind')='case'`
            : c.proposalId !== undefined
              ? db`a.id=${c.proposalId}`
              : db`1=1`
        }`;
      const [source] = sources;
      if (!source)
        return yield* conflict(
          c.action === "quarantine-case"
            ? "Choose an active executable case."
            : "That published revision is unavailable.",
        );
      if (sources.length !== 1) return yield* conflict("Choose an exact published revision.");
      const scope = source.storageScope;
      const [current] = yield* latest(scope, c.key);
      if (!current || current.version !== c.expectedVersion)
        return yield* conflict("Refresh the active asset version.");
      const content = yield* decodeContent(source.content);
      if (
        c.action === "quarantine-case" &&
        (content.kind !== "case" || current.status === "quarantined")
      )
        return yield* conflict("Choose an active executable case.");
      if (
        c.action === "restore-asset" &&
        content.kind === "case" &&
        (yield* db`SELECT 1 FROM governance_asset WHERE project_scope=${scope} AND asset_key=${c.key} AND status='quarantined' AND version>=${version} LIMIT 1`)
          .length
      )
        return yield* conflict("Admit a new tested revision to restore coverage after quarantine.");
      if (c.action === "restore-asset" && source.status !== "active")
        return yield* conflict("Choose a previously active release for restoration.");
      yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,required_commit,decision,note,version,status,proposed_by,decided_by,request_id,knowledge_project_id)
        VALUES(${c.commandId},${scope},${c.key},${current.version},${source.content},${yield* hash(encodeIdentity([scope, c.key, current.version, source.content, source.requiredCommit]))},${source.requiredCommit},'approve',${c.note},${current.version + 1},${c.action === "quarantine-case" ? "quarantined" : "active"},${s.sessionId},${s.sessionId},${c.requestId},${source.knowledgeProject})`;
      return;
    }
    const row = yield* proposalFor(project, knowledgeScope, c.proposalId);
    const scope = row.storageScope;
    if (row.decision !== null) return yield* conflict("This proposal already has a decision.");
    const content = yield* decodeContent(row.content);
    const [published] = yield* latest(scope, row.key);
    if (c.action === "decide-asset") {
      if (c.contentHash !== row.contentHash)
        return yield* conflict("The reviewed proposal differs from this revision.");
      if (c.decision === "approve") {
        if ((published?.version ?? 0) !== row.baseVersion)
          return yield* conflict(
            "A concurrent proposal was published. Compare both versions and rebase.",
          );
        yield* validateCase(project, content);
        if (content.kind === "case" && published?.status === "quarantined") {
          const [quarantine] = yield* db<{
            at: number;
          }>`SELECT happened_at AS at FROM governance_audit WHERE id=${published.id}`;
          const { receipt: nextTrial } = yield* receiptFor(project, content.trialReceiptId);
          if (!quarantine || nextTrial.startedAt <= quarantine.at)
            return yield* conflict("Run the exact case after quarantine before readmitting it.");
          const old = yield* decodeContent(published.content);
          if (old.kind === "case" && old.trialReceiptId === content.trialReceiptId)
            return yield* conflict("Run the case again after quarantine.");
        }
        if (
          content.kind === "policy" &&
          !(yield* db`SELECT 1 FROM governance_comparison WHERE proposal_id=${row.id} LIMIT 1`)
            .length
        )
          return yield* conflict("Compare both policies against historical scenarios first.");
      }
      yield* db`UPDATE governance_asset SET decision=${c.decision},note=${c.note},decided_by=${s.sessionId},version=${c.decision === "approve" ? row.baseVersion + 1 : null} WHERE id=${row.id}`;
      return;
    }
    if (content.kind !== "policy" || (published?.version ?? 0) !== row.baseVersion)
      return yield* conflict("Choose a current, unpublished verification policy.");
    if (new Set(c.samples.map((sample) => sample.receiptId)).size !== c.samples.length)
      return yield* conflict("Choose distinct historical scenarios.");
    if ((yield* db`SELECT 1 FROM governance_comparison WHERE proposal_id=${row.id}`).length)
      return yield* conflict(
        "A saved comparison is immutable. Propose another revision to change the sample.",
      );
    const prior = published ? yield* decodeContent(published.content) : null;
    for (const sample of c.samples) {
      const end = yield* receiptFor(project, sample.receiptId);
      const rows = yield* db<{
        receipt: string | null;
      }>`SELECT receipt_json AS receipt FROM development_check WHERE attempt_id=${end.attempt} AND round<=${end.round} ORDER BY round DESC`;
      let streak = 0;
      for (const v of rows) {
        if (!v.receipt) break;
        const obs = yield* decodeReceipt(v.receipt);
        if (
          obs.status !== "recorded" ||
          obs.candidateSha !== end.receipt.candidateSha ||
          encodeCriterion(obs.criterion) !== encodeCriterion(end.receipt.criterion)
        )
          break;
        streak++;
      }
      yield* db`INSERT INTO governance_comparison VALUES(${row.id},${sample.receiptId},${Number(sample.expectedReady)},${sample.rationale},${Number(streak >= (prior?.kind === "policy" ? prior.rounds : 2))},${Number(streak >= content.rounds)},${streak})`;
    }
  });
  const adoption = Effect.fnUntraced(function* (c: Adoption) {
    if (c.generation !== (yield* generation(c)))
      return yield* conflict("The asset snapshot changed. Review the new baseline.");
    const [row] =
      yield* db<AssetRow>`${proposals} WHERE a.asset_key=${c.key} AND a.version=${c.version}
      AND ${c.scope === "global" ? db`a.project_scope=''` : db`a.project_scope<>''`}
      AND json_extract(a.content,'$.kind')=${c.action === "run-case" ? "case" : "knowledge"}
      AND a.id IN (SELECT proposal_id FROM governance_snapshot_entry WHERE request_id=${c.requestId} AND route_version=${c.routeVersion} AND generation=${c.generation})`;
    if (!row) return yield* conflict("This version is outside the confirmed asset snapshot.");
    const scope = row.storageScope;
    if (
      row.status !== "active" ||
      (yield* db`SELECT 1 FROM governance_asset WHERE project_scope=${scope} AND asset_key=${c.key} AND status='quarantined' AND version>${c.version} LIMIT 1`)
        .length
    )
      return yield* conflict(
        "This case is quarantined. Its condition needs a newly admitted case or equivalent execution.",
      );
    const [author] = yield* db<{
      result: string;
    }>`SELECT result FROM development_attempt WHERE request_id=${c.requestId} AND route_version=${c.routeVersion}
      AND kind='author' AND json_extract(result,'$.candidate.sha')=${c.candidateSha}`;
    if (!author)
      return yield* conflict("The selected candidate does not belong to this request and route.");
    const { candidate } = yield* decodeCandidate(author.result);
    const eligibility = yield* prerequisite(candidate, row.requiredCommit);
    if (eligibility === "unknown") return yield* conflict("The candidate worktree is unavailable.");
    if (eligibility === "missing-commit")
      return yield* conflict(
        "The candidate does not contain the prerequisite commit " + row.requiredCommit,
      );
    return { row, content: yield* decodeContent(row.content), candidate };
  });

  const writeBack = Effect.fnUntraced(function* (c: Command) {
    if (c.action !== "restore-asset" && !(c.action === "decide-asset" && c.decision === "approve"))
      return;
    const id = c.action === "restore-asset" ? c.commandId : c.proposalId;
    const [row] = yield* db<{ projectId: string }>`
      SELECT r.project_id AS projectId FROM development_request r JOIN governance_asset a
      ON a.id=${id} AND a.version IS NOT NULL AND json_extract(a.content,'$.kind')='knowledge'
      WHERE r.id=${c.requestId}`;
    if (row) yield* syncKnowledgeVault(db, row.projectId);
  });
  const syncPublication = (c: Command) =>
    writeBack(c).pipe(
      Effect.catch(() =>
        Effect.logWarning("Could not synchronize a published knowledge version.", {
          requestId: c.requestId,
        }),
      ),
    );

  const write = Effect.fn("Governance.write")(function* (s: AuthenticatedSession, c: Command) {
    const encoded = yield* encodeCommand(c).pipe(
      Effect.mapError(() => conflict("The governance command is invalid.")),
    );
    const inputHash = yield* hash(encodeIdentity([s.subject, s.sessionId, encoded]));
    const replay = Effect.fnUntraced(function* () {
      yield* review.authorize(s);
      const [prior] = yield* db<{
        inputHash: string;
      }>`SELECT input_hash AS inputHash FROM governance_command WHERE id=${c.commandId}`;
      if (prior && prior.inputHash !== inputHash)
        return yield* new CodeAgentRequestError({
          reason: "command-conflict",
          message: "The command ID was used for a different governance action.",
        });
      return prior !== undefined;
    });
    if (yield* replay()) {
      yield* syncPublication(c);
      return yield* read(s, c);
    }
    if (c.action === "run-case") {
      yield* route(c, true);
      const asset = yield* adoption(c);
      if (asset.content.kind !== "case") return yield* conflict("Select an executable case.");
      yield* validation.run(s, {
        commandId: c.commandId,
        requestId: c.requestId,
        routeVersion: c.routeVersion,
        candidateSha: c.candidateSha,
        criterion: asset.content.criterion,
      });
    }
    yield* db.withTransaction(
      Effect.gen(function* () {
        if (yield* replay()) return;
        const { projectId } = yield* route(c, c.action !== "capture-document");
        switch (c.action) {
          case "capture-document":
            yield* captureDocumentExcerpt(db, projectId, c, c.excerpt);
            break;
          case "decide-document":
            if (c.reusableConclusion && c.decision !== "approve")
              return yield* conflict("Capture a conclusion from an approved document.");
            yield* documentCommand(s, c);
            if (c.reusableConclusion)
              yield* captureDocumentExcerpt(db, projectId, c, c.reusableConclusion);
            break;
          case "revise-document":
          case "raise-question":
          case "answer-question":
            yield* documentCommand(s, c);
            break;
          case "refresh-snapshot": {
            if (c.expectedGeneration !== (yield* generation(c)))
              return yield* conflict(
                "Refresh the current snapshot before confirming a replacement.",
              );
            yield* captureAssetSnapshot(
              db,
              c.requestId,
              c.routeVersion,
              projectId,
              c.expectedGeneration + 1,
              s.sessionId,
              c.note,
            );
            break;
          }
          case "run-case":
          case "record-use": {
            const { row, content, candidate } = yield* adoption(c);
            if (c.action === "record-use") {
              if (content.kind !== "knowledge" || c.receiptId !== null)
                return yield* conflict(
                  "Knowledge needs an artifact citation. Run a case through its executor.",
                );
              const token = c.scope + "/" + c.key + "@" + c.version;
              const doc = /^(requirement|design)@(\d+)$/u.exec(c.citation);
              if (doc) {
                const match = (yield* history(c)).find(
                  (v) =>
                    v.stage === doc[1] && v.revision === Number(doc[2]) && v.decision === "approve",
                );
                if (!match || !cites(match.body, token))
                  return yield* conflict("The approved document must cite " + token);
              } else {
                if (
                  !/^[\w.-]+(?:\/[\w.-]+)*$/u.test(c.citation) ||
                  c.citation.split("/").some((part) => part === "." || part === "..")
                )
                  return yield* conflict("Choose a relative artifact path in this candidate.");
                const file = yield* vcs.run({
                  command: "git",
                  args: ["show", candidate.sha + ":" + c.citation],
                  cwd: candidate.worktree,
                  operation: "Governance.readCitation",
                  allowNonZeroExit: true,
                  maxOutputBytes: 262144,
                });
                if (file.exitCode !== 0 || !cites(file.stdout, token))
                  return yield* conflict("The candidate artifact must cite " + token);
              }
            } else {
              const { receipt } = yield* receiptFor(projectId, c.commandId);
              if (
                content.kind !== "case" ||
                receipt.requestId !== c.requestId ||
                receipt.routeVersion !== c.routeVersion ||
                receipt.candidateSha !== c.candidateSha ||
                encodeCriterion(receipt.criterion) !== encodeCriterion(content.criterion)
              )
                return yield* conflict(
                  "The executor did not produce a receipt for this pinned case and candidate.",
                );
            }
            const citation = c.action === "record-use" ? c.citation : c.commandId;
            yield* db`INSERT INTO governance_use VALUES(${c.requestId},${c.routeVersion},${c.generation},${row.id},${c.candidateSha},${citation},${c.action === "run-case" ? c.commandId : null})
            ON CONFLICT(request_id,route_version,generation,proposal_id,candidate_sha,citation) DO NOTHING`;
            break;
          }
          default:
            yield* writeAsset(s, c, projectId);
        }
        yield* db`INSERT INTO governance_audit VALUES(${c.commandId},${c.requestId},${c.routeVersion},${c.action},${s.subject},${s.sessionId},${yield* Clock.currentTimeMillis})`;
        yield* db`INSERT INTO governance_command VALUES(${c.commandId},${inputHash})`;
      }),
    );
    yield* syncPublication(c);
    return yield* read(s, c);
  }, protect);
  return { read, write };
});
export class Governance extends Context.Service<Governance, Effect.Success<typeof make>>()(
  "t3/codeagent/Governance",
) {}
export const layer = Layer.effect(Governance, make);
