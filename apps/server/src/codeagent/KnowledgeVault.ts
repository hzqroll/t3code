// @effect-diagnostics nodeBuiltinImport:off -- Inspect the registered checkout with the local Git executable and canonical host paths.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  CodeAgentKnowledgeContent,
  CodeAgentKnowledgeState,
  CodeAgentRequestError,
  type CodeAgentKnowledgeRevision,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { conflict } from "./GovernanceBaseline.ts";
import { knowledgeProjectBinding } from "./KnowledgeVaultScope.ts";
import {
  digest,
  discoverProjects,
  fileError,
  GlobalDirectory,
  initializeVault,
  normalizedRemote,
  openVaultRoot,
  ownProjectPath,
  scanCards,
  semanticDigest,
  type VaultCard,
  type VaultProject,
  writeCard,
  writeProjectDescription,
} from "./KnowledgeVaultFiles.ts";

type Db = SqlClient.SqlClient;
type State = CodeAgentKnowledgeState;
type Available = State["available"][number];
type Project = { id: string; name: string };
type Configuration = {
  configuredPath: string | null;
  defaultFolder: string | null;
  initializedPath: string | null;
  initializedIdentity: string | null;
  importedProject: string | null;
  bindingConfirmed: number;
  canonicalScope: string | null;
  stateJson: string | null;
};
type Repository = { id: string; name: string; folder: string; branch: string; version: number };
type Tracked = { scope: string; key: string; path: string; version: number; digest: string };

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const decodeContent = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeAgentKnowledgeContent));
const encodeContent = Schema.encodeSync(Schema.fromJsonString(CodeAgentKnowledgeContent));
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(CodeAgentKnowledgeState));
const isRequestError = Schema.is(CodeAgentRequestError);
const protect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((error) =>
      isRequestError(error)
        ? error
        : new CodeAgentRequestError({
            reason: "storage-unavailable",
            message: "The knowledge vault state could not be saved or read.",
          }),
    ),
  );
const file = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: fileError });
const gitProcess = NodeUtil.promisify(NodeChildProcess.execFile);
const inspectRepository = async (repository: Repository) => {
  if (!NodePath.isAbsolute(repository.folder)) return null;
  const local = await NodeFSP.realpath(repository.folder);
  const git = async (args: readonly string[]) =>
    (
      await gitProcess(
        "git",
        ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
        {
          cwd: local,
          timeout: 4000,
          maxBuffer: 65536,
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_SYSTEM: "/dev/null",
            GIT_CONFIG: undefined,
            GIT_TERMINAL_PROMPT: "0",
            GIT_CONFIG_COUNT: "0",
            GIT_CONFIG_PARAMETERS: undefined,
            GIT_DIR: undefined,
            GIT_COMMON_DIR: undefined,
            GIT_WORK_TREE: undefined,
            GIT_INDEX_FILE: undefined,
            GIT_ALLOW_PROTOCOL: "file",
          },
        },
      )
    ).stdout.trim();
  if ((await NodeFSP.realpath(await git(["rev-parse", "--show-toplevel"]))) !== local) return null;
  const branch = "refs/heads/" + repository.branch;
  if (
    !repository.branch ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(await git(["show-ref", "--verify", "--hash", branch]))
  )
    return null;
  const remote = await git(["config", "--local", "--get", "remote.origin.url"]).catch(() => null);
  return { folder: local, remote };
};

const projectFor = Effect.fnUntraced(function* (db: Db, projectId: string) {
  const [project] =
    yield* db<Project>`SELECT id,name FROM development_project WHERE id=${projectId}`;
  return project ?? (yield* conflict("The project is unavailable."));
});

const configuration = Effect.fnUntraced(function* (db: Db, projectId: string) {
  const [row] = yield* db<Configuration>`SELECT configured_path AS configuredPath,
    default_folder AS defaultFolder, initialized_path AS initializedPath,
    initialized_identity AS initializedIdentity, imported_project AS importedProject,
    binding_confirmed AS bindingConfirmed, canonical_scope AS canonicalScope,
    state_json AS stateJson FROM knowledge_vault_project WHERE project_id=${projectId}`;
  return (
    row ?? {
      configuredPath: null,
      defaultFolder: null,
      initializedPath: null,
      initializedIdentity: null,
      importedProject: null,
      bindingConfirmed: 0,
      canonicalScope: null,
      stateJson: null,
    }
  );
});

const rootFor = (config: Configuration) =>
  config.configuredPath ??
  (config.defaultFolder === null ? null : NodePath.join(config.defaultFolder, "工程知识库"));
const empty = (config: Configuration): State => ({
  configuredPath: config.configuredPath,
  rootPath: rootFor(config),
  status: rootFor(config) === null ? "waiting-for-project-directory" : "pending-sync",
  detail: null,
  lastSyncedAt: null,
  bindingCandidates: [],
  revisions: [],
  available: [],
});
const lastState = (config: Configuration) => {
  const state = decodeState(config.stateJson);
  return state._tag === "Some" ? state.value : empty(config);
};

const findReleases = Effect.fnUntraced(function* (db: Db, projectId: string, knowledgeId: string) {
  const rows = yield* db<
    Omit<Available, "content" | "path" | "title"> & { content: string; title: string | null }
  >`
    SELECT CASE a.project_scope WHEN '' THEN 'global' ELSE 'project' END AS scope, a.asset_key AS key,
      a.version, a.content, a.required_commit AS requiredCommit, json_extract(d.content,'$.title') AS title
    FROM governance_asset a LEFT JOIN knowledge_capture_draft d ON d.release_id=a.id AND d.state='published'
    WHERE a.project_scope IN ('',${projectId}) AND (a.project_scope='' OR a.knowledge_project_id=${knowledgeId}) AND a.status='active'
      AND json_extract(a.content,'$.kind')='knowledge' AND a.version=(
        SELECT MAX(v.version) FROM governance_asset v
        WHERE v.project_scope=a.project_scope AND v.asset_key=a.asset_key)
    ORDER BY a.project_scope, a.asset_key`;
  return yield* Effect.forEach(rows, ({ title, ...row }) =>
    Effect.map(
      decodeContent(row.content),
      (content) =>
        ({ ...row, ...(title ? { title } : {}), content, path: null }) satisfies Available,
    ),
  );
});

const identity = (scope: string, key: string) => encodeJson([scope, key]);
const projectScope = (scope: Available["scope"], projectId: string) =>
  scope === "global" ? "" : projectId;

const persistState = Effect.fnUntraced(function* (db: Db, projectId: string, state: State) {
  const json = encodeJson(state);
  yield* db`INSERT INTO knowledge_vault_project(project_id,state_json) VALUES(${projectId},${json})
    ON CONFLICT(project_id) DO UPDATE SET state_json=excluded.state_json WHERE state_json IS NOT excluded.state_json`;
  return state;
});

export const getKnowledgeVault = Effect.fn("KnowledgeVault.get")(function* (
  db: Db,
  projectId: string,
) {
  yield* projectFor(db, projectId);
  const config = yield* configuration(db, projectId);
  const saved = lastState(config);
  const releases = yield* findReleases(
    db,
    config.canonicalScope ?? projectId,
    config.importedProject ?? projectId,
  );
  const paths = new Map(saved.available.map((p) => [identity(p.scope, p.key), p]));
  return {
    ...saved,
    available: releases.map((release) => {
      const tracked = paths.get(identity(release.scope, release.key));
      return { ...release, path: tracked?.version === release.version ? tracked.path : null };
    }),
  } satisfies State;
}, protect);

const bindKnowledgeRepository = Effect.fn("KnowledgeVault.bindRepository")(function* (
  db: Db,
  projectId: string,
  repository: Repository,
  folder: string,
  remote: string | null,
) {
  yield* db.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* db<{ id: string }>`SELECT id FROM development_repository
      WHERE id=${repository.id} AND project_id=${projectId} AND version=${repository.version}`;
      if (!row) return;
      yield* db`INSERT INTO knowledge_vault_repository(repository_id,folder,remote,version)
      VALUES(${repository.id},${folder},${normalizedRemote(remote)},${repository.version})
      ON CONFLICT(repository_id) DO UPDATE SET folder=excluded.folder,remote=excluded.remote,version=excluded.version`;
      yield* db`INSERT INTO knowledge_vault_project(project_id,default_folder) VALUES(${projectId},${folder})
      ON CONFLICT(project_id) DO UPDATE SET default_folder=COALESCE(default_folder,excluded.default_folder)`;
    }),
  );
}, protect);

const seedRepositories = Effect.fnUntraced(function* (db: Db, projectId: string) {
  const unknown =
    yield* db<Repository>`SELECT d.id,d.name,d.folder,d.base_branch AS branch,d.version
    FROM development_repository d LEFT JOIN knowledge_vault_repository v ON v.repository_id=d.id AND v.version=d.version
    WHERE d.project_id=${projectId} AND v.repository_id IS NULL ORDER BY d.rowid`;
  for (const repository of unknown) {
    const checked = yield* file(() => inspectRepository(repository)).pipe(Effect.option);
    if (checked._tag === "None" || checked.value === null) continue;
    yield* bindKnowledgeRepository(
      db,
      projectId,
      repository,
      checked.value.folder,
      checked.value.remote,
    );
  }
});

function pickProject(
  projects: readonly VaultProject[],
  projectId: string,
  importedProject: string | null,
  bindingConfirmed: boolean,
  remotes: ReadonlySet<string>,
) {
  const own = projects.filter((record) => record.projectId === projectId);
  const matches = projects.filter((record) => record.remotes.some((remote) => remotes.has(remote)));
  const imported =
    importedProject === null
      ? []
      : projects.filter((record) => record.projectId === importedProject);
  if (own.length > 0)
    return {
      target: own.length === 1 ? own[0] : undefined,
      candidates: own,
      blocked: own.length !== 1,
    };
  if (importedProject !== null) {
    const candidates = Array.from(new Set([...imported, ...matches]));
    const blocked = imported.length !== 1 || (!bindingConfirmed && candidates.length > 1);
    return {
      target: blocked ? undefined : imported[0],
      candidates,
      blocked,
    };
  }
  return {
    target: matches.length === 1 ? matches[0] : undefined,
    candidates: matches,
    blocked: matches.length > 1,
  };
}

const resolveScope = Effect.fnUntraced(function* (
  db: Db,
  project: Project,
  config: Configuration,
  root: string,
  rootIdentity: string,
  knowledgeId: string,
  remotes: ReadonlySet<string>,
) {
  const [known] = yield* db<{ scope: string }>`
    SELECT project_scope AS scope FROM knowledge_vault_identity
    WHERE root=${root} AND root_identity=${rootIdentity} AND knowledge_id=${knowledgeId}`;
  const previous = known
    ? []
    : yield* db<{ scope: string; remote: string }>`
    SELECT v.project_id AS scope,r.remote FROM knowledge_vault_project v
    JOIN development_repository d ON d.project_id=v.project_id
    JOIN knowledge_vault_repository r ON r.repository_id=d.id AND r.version=d.version
    WHERE v.initialized_path=${root} AND v.initialized_identity=${rootIdentity} AND r.remote IS NOT NULL
      AND COALESCE(v.imported_project,v.project_id)=${knowledgeId}
      AND EXISTS(SELECT 1 FROM governance_asset a WHERE a.project_scope=v.project_id
        AND a.version IS NOT NULL AND json_extract(a.content,'$.kind')='knowledge')
    ORDER BY v.rowid`;
  const previousScope = previous.find(({ remote }) => remotes.has(remote))?.scope;
  const scope = known?.scope ?? previousScope ?? project.id;
  if (known && scope !== project.id && scope !== config.canonicalScope) {
    const verified = yield* db<{
      remote: string;
    }>`SELECT remote FROM knowledge_vault_identity_remote
      WHERE root=${root} AND root_identity=${rootIdentity} AND knowledge_id=${knowledgeId}`;
    if (!verified.some(({ remote }) => remotes.has(remote))) return null;
  }
  yield* db`INSERT INTO knowledge_vault_identity(root,root_identity,knowledge_id,project_scope)
    VALUES(${root},${rootIdentity},${knowledgeId},${scope})
    ON CONFLICT(root,root_identity,knowledge_id) DO NOTHING`;
  for (const remote of remotes) {
    yield* db`INSERT INTO knowledge_vault_identity_remote(root,root_identity,knowledge_id,remote)
      VALUES(${root},${rootIdentity},${knowledgeId},${remote})
      ON CONFLICT(root,root_identity,knowledge_id,remote) DO NOTHING`;
  }
  yield* db`UPDATE knowledge_vault_project SET canonical_scope=${scope}
    WHERE project_id=${project.id} AND canonical_scope IS NOT ${scope}`;
  return scope;
});

const sync = Effect.fnUntraced(function* (db: Db, project: Project) {
  const config = yield* configuration(db, project.id);
  const rootPath = rootFor(config);
  let canonicalScope = config.canonicalScope ?? project.id;
  const previousKnowledgeId = config.importedProject ?? project.id;
  let releases = yield* findReleases(db, canonicalScope, previousKnowledgeId);
  const persist = (state: State) => persistState(db, project.id, state);
  if (rootPath === null) return yield* persist({ ...empty(config), available: releases });
  const opened = yield* file(() =>
    openVaultRoot(
      rootPath,
      config.initializedPath,
      config.initializedIdentity,
      config.configuredPath === null,
    ),
  ).pipe(Effect.result);
  if (opened._tag === "Failure")
    return yield* persist({
      ...empty(config),
      ...lastState(config),
      configuredPath: config.configuredPath,
      rootPath,
      status: "unavailable",
      detail: opened.failure,
      available: releases,
    });

  const { root, identity: rootIdentity } = opened.success;
  yield* db`UPDATE knowledge_vault_project SET initialized_path=${root}, initialized_identity=${rootIdentity}
    WHERE project_id=${project.id} AND (initialized_path IS NOT ${root} OR initialized_identity IS NOT ${rootIdentity})`;
  const detail: string[] = [];
  const attempt = <A>(operation: () => Promise<A>) =>
    file(operation).pipe(
      Effect.catch((reason) => {
        detail.push(reason);
        return Effect.void;
      }),
    );
  yield* attempt(() => initializeVault(root));
  const repos = yield* db<{ id: string; name: string; remote: string | null }>`
    SELECT d.id,d.name,v.remote FROM development_repository d
    JOIN knowledge_vault_repository v ON v.repository_id=d.id AND v.version=d.version
    WHERE d.project_id=${project.id} ORDER BY d.rowid`;
  const remotes = new Set(repos.flatMap((repo) => (repo.remote === null ? [] : [repo.remote])));
  const projects = yield* attempt(() => discoverProjects(root));
  const selection = projects
    ? pickProject(
        projects,
        project.id,
        config.importedProject,
        config.bindingConfirmed === 1,
        remotes,
      )
    : null;
  const resolvedProjectPath =
    !selection || selection.blocked
      ? null
      : (selection.target?.path ??
        (repos.length > 0 || releases.some((release) => release.scope === "project")
          ? yield* attempt(() => ownProjectPath(root, project.id, project.name))
          : null));
  if (selection?.blocked) {
    if (
      selection.candidates.length > 1 &&
      config.bindingConfirmed === 0 &&
      canonicalScope !== project.id
    ) {
      canonicalScope = project.id;
      yield* db`UPDATE knowledge_vault_project SET canonical_scope=NULL WHERE project_id=${project.id}`;
    }
    detail.push(
      config.importedProject && selection.candidates.length === 0
        ? "The selected project directory is unavailable."
        : "Choose which project directory to use before synchronizing project knowledge.",
    );
  }
  let projectPath = resolvedProjectPath;
  if (resolvedProjectPath) {
    const selected = selection?.target;
    const description =
      selected && selected.projectId !== project.id
        ? { id: selected.projectId, name: selected.name }
        : project;
    const scope = yield* resolveScope(
      db,
      project,
      config,
      root,
      rootIdentity,
      description.id,
      remotes,
    );
    if (scope === null) {
      detail.push(
        "The matched project could not be verified against a previously bound repository.",
      );
      projectPath = null;
      canonicalScope = project.id;
      yield* db`UPDATE knowledge_vault_project SET canonical_scope=NULL WHERE project_id=${project.id}`;
    } else {
      canonicalScope = scope;
      const described = yield* attempt(async () => {
        await writeProjectDescription(root, resolvedProjectPath, description, repos, selected);
        return true;
      });
      if (!described && !selected) projectPath = null;
    }
  }
  if (
    projectPath &&
    selection?.target &&
    selection.target.projectId !== project.id &&
    config.importedProject === null
  )
    yield* db`UPDATE knowledge_vault_project SET imported_project=${selection.target.projectId} WHERE project_id=${project.id}`;
  const knowledgeId = selection?.target?.projectId ?? previousKnowledgeId;
  if (
    canonicalScope !== (config.canonicalScope ?? project.id) ||
    knowledgeId !== previousKnowledgeId
  )
    releases = yield* findReleases(db, canonicalScope, knowledgeId);
  const globalCards = yield* attempt(() => scanCards(root, GlobalDirectory, "global"));
  const projectCards = projectPath
    ? yield* attempt(() => scanCards(root, projectPath!, "project"))
    : undefined;
  const issues = [...(globalCards?.issues ?? []), ...(projectCards?.issues ?? [])];
  const remainingIssues =
    (globalCards?.invalid ?? 0) + (projectCards?.invalid ?? 0) - issues.length;
  if (remainingIssues > 0) issues.push(`And ${remainingIssues} more invalid Markdown files.`);
  const cards = [...(globalCards?.cards ?? []), ...(projectCards?.cards ?? [])];
  const byCard = new Map<string, VaultCard[]>();
  for (const card of cards) {
    const key = identity(card.scope, card.key);
    const existing = byCard.get(key);
    if (existing) existing.push(card);
    else byCard.set(key, [card]);
  }
  const trackedRows =
    yield* db<Tracked>`SELECT project_scope AS scope,asset_key AS key,path,version,digest
    FROM knowledge_vault_file WHERE root=${root} AND project_scope IN ('',${canonicalScope})`;
  const tracked = new Map(
    trackedRows.map((row) => [identity(row.scope === "" ? "global" : "project", row.key), row]),
  );
  const byRelease = new Map(
    releases.map((release) => [identity(release.scope, release.key), release]),
  );
  const returned = new Set(
    (yield* db<{ id: string }>`SELECT revision_id AS id FROM knowledge_vault_decision
    WHERE project_id=${project.id} AND decision='return'`).map((row) => row.id),
  );
  const revisions = new Map<string, CodeAgentKnowledgeRevision>();
  const previouslyApproved = new Set<string>();
  const paths = new Map<string, string>();
  const now = yield* Clock.currentTimeMillis;
  const created = DateTime.formatIso(DateTime.makeUnsafe(now)).slice(0, 10);
  for (const [id, duplicates] of byCard) {
    const release = byRelease.get(id);
    const baseline = tracked.get(id);
    const releaseDigest = release ? semanticDigest(release.content, release.requiredCommit) : null;
    const distinct = new Set(duplicates.map((card) => card.digest));
    if (duplicates.length > 1)
      detail.push("More than one file uses the same knowledge identifier.");
    for (const card of duplicates) {
      if (
        card.digest === releaseDigest ||
        (release && distinct.size === 1 && card.digest === baseline?.digest)
      )
        continue;
      if (!release || !baseline) {
        const historical = yield* db<{
          content: string;
          requiredCommit: string | null;
          knowledgeId: string | null;
        }>`
          SELECT content,required_commit AS requiredCommit,knowledge_project_id AS knowledgeId FROM governance_asset
          WHERE project_scope=${projectScope(card.scope, canonicalScope)} AND asset_key=${card.key}
          AND version IS NOT NULL AND json_extract(content,'$.kind')='knowledge' ORDER BY version DESC`;
        if (
          card.scope === "project" &&
          !release &&
          historical.length &&
          historical[0]!.knowledgeId !== knowledgeId
        ) {
          issues.push(
            card.path +
              ": This codeagent-id is reserved by another knowledge project. Choose a new identifier to review this file.",
          );
          continue;
        }
        const history =
          card.scope === "project"
            ? historical.filter((item) => item.knowledgeId === knowledgeId)
            : historical;
        const known = yield* Effect.forEach(history, (item) =>
          decodeContent(item.content).pipe(
            Effect.map((content) => semanticDigest(content, item.requiredCommit)),
          ),
        );
        if (known.includes(card.digest)) {
          previouslyApproved.add(card.path);
          continue;
        }
      }
      const baseVersion = release?.version ?? 0;
      const kind =
        distinct.size > 1 || (!!release && (!baseline || baseline.version !== release.version))
          ? "conflict"
          : release
            ? "revision"
            : "new";
      const contentHash = digest(encodeJson([card.scope, card.key, baseVersion, card.digest]));
      const revisionId = digest(encodeJson([root, contentHash]));
      if (returned.has(revisionId) || revisions.has(revisionId)) continue;
      revisions.set(revisionId, {
        id: revisionId,
        scope: card.scope,
        key: card.key,
        path: card.path,
        kind,
        baseVersion,
        contentHash,
        content: card.content,
        requiredCommit: card.requiredCommit,
        approved: release
          ? {
              version: release.version,
              content: release.content,
              requiredCommit: release.requiredCommit,
            }
          : null,
      });
    }
  }
  for (const [id, release] of byRelease) {
    const base =
      release.scope === "global" ? globalCards && GlobalDirectory : projectCards && projectPath;
    if (!base) continue;
    const candidates = byCard.get(id) ?? [];
    const baseline = tracked.get(id);
    const releasedDigest = semanticDigest(release.content, release.requiredCommit);
    const card =
      candidates.length <= 1
        ? candidates[0]
        : (candidates.find(
            (candidate) => candidate.digest === releasedDigest && candidate.path === baseline?.path,
          ) ?? candidates.find((candidate) => candidate.digest === releasedDigest));
    if (candidates.length > 1 && !card) continue;
    if (
      card &&
      card.digest !== releasedDigest &&
      card.digest !== baseline?.digest &&
      !previouslyApproved.has(card.path)
    ) {
      if (baseline?.version !== release.version)
        detail.push("A published version is waiting for review of a Markdown edit.");
      continue;
    }
    if (!card && baseline?.version === release.version) continue;
    const relative = yield* attempt(() =>
      writeCard(root, base, release, card, created, release.title),
    );
    if (!relative) {
      detail.push(
        `${release.key} v${release.version} is published. Restore write access and sync to retry.`,
      );
      continue;
    }
    paths.set(id, relative);
    yield* db`INSERT INTO knowledge_vault_file(root,project_scope,asset_key,path,version,digest)
      VALUES(${root},${projectScope(release.scope, canonicalScope)},${release.key},${relative},${release.version},${releasedDigest})
      ON CONFLICT(root,project_scope,asset_key) DO UPDATE SET path=excluded.path,version=excluded.version,digest=excluded.digest`;
  }
  return yield* persist({
    configuredPath: config.configuredPath,
    rootPath,
    status: detail.length === 0 ? "ready" : "pending-sync",
    detail:
      [...new Set([...detail, ...issues])].join("\n") ||
      (projectPath === null && repos.length === 0
        ? "Register a local repository to create this project's knowledge folder. General knowledge is already available."
        : null),
    lastSyncedAt: now,
    bindingCandidates: (selection?.blocked ? selection.candidates : []).map(
      ({ projectId, name, path: folder }) => ({
        projectId,
        name,
        path: folder,
      }),
    ),
    revisions: Array.from(revisions.values()),
    available: releases.map((release) => ({
      ...release,
      path: paths.get(identity(release.scope, release.key)) ?? null,
    })),
  });
});

export const syncKnowledgeVault = Effect.fn("KnowledgeVault.sync")(function* (
  db: Db,
  projectId: string,
) {
  const project = yield* projectFor(db, projectId);
  yield* seedRepositories(db, projectId);
  return yield* db.withTransaction(sync(db, project));
}, protect);

export const syncKnowledgeVaults = Effect.fn("KnowledgeVault.syncAll")(function* (db: Db) {
  const projects = yield* db<{ id: string }>`SELECT id FROM development_project ORDER BY rowid`;
  for (const project of projects) {
    yield* syncKnowledgeVault(db, project.id).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Knowledge vault synchronization failed.", {
          projectId: project.id,
          reason: error.reason,
        }),
      ),
    );
  }
}, protect);

export const setKnowledgeVaultPath = Effect.fn("KnowledgeVault.setPath")(function* (
  db: Db,
  input: { projectId: string; path: string | null },
  _actor: string,
) {
  yield* projectFor(db, input.projectId);
  if (input.path !== null && (!NodePath.isAbsolute(input.path) || input.path.includes("\0")))
    return yield* conflict("Use an absolute directory path on the codeAgent host.");
  const folder = input.path === null ? null : NodePath.normalize(input.path);
  yield* db`INSERT INTO knowledge_vault_project(project_id,configured_path) VALUES(${input.projectId},${folder})
    ON CONFLICT(project_id) DO UPDATE SET configured_path=excluded.configured_path,initialized_path=NULL,initialized_identity=NULL,
      imported_project=NULL,binding_confirmed=0,canonical_scope=NULL,state_json=NULL WHERE configured_path IS NOT excluded.configured_path`;
}, protect);

export const configureKnowledgeVault = Effect.fn("KnowledgeVault.configure")(function* (
  db: Db,
  input: { projectId: string; path: string | null },
  actor: string,
) {
  yield* setKnowledgeVaultPath(db, input, actor);
  return yield* syncKnowledgeVault(db, input.projectId);
}, protect);

export const bindKnowledgeProject = Effect.fn("KnowledgeVault.bindProject")(function* (
  db: Db,
  input: { projectId: string; knowledgeProjectId: string },
  _actor: string,
) {
  const current = yield* syncKnowledgeVault(db, input.projectId);
  const candidates = current.bindingCandidates.filter(
    (candidate) => candidate.projectId === input.knowledgeProjectId,
  );
  if (current.status === "unavailable" || candidates.length !== 1)
    return yield* conflict("Refresh and choose one matching knowledge project directory.");
  yield* db`UPDATE knowledge_vault_project SET imported_project=${input.knowledgeProjectId},binding_confirmed=1,canonical_scope=NULL
    WHERE project_id=${input.projectId}`;
  return yield* syncKnowledgeVault(db, input.projectId);
}, protect);

export const decideKnowledgeRevision = Effect.fn("KnowledgeVault.decideRevision")(function* (
  db: Db,
  input: {
    projectId: string;
    revisionId: string;
    contentHash: string;
    decision: "approve" | "return";
  },
  actor: string,
) {
  const state = yield* syncKnowledgeVault(db, input.projectId);
  yield* db.withTransaction(
    Effect.gen(function* () {
      const [previous] = yield* db<{
        decision: string;
        contentHash: string;
      }>`SELECT decision,content_hash AS contentHash FROM knowledge_vault_decision
      WHERE project_id=${input.projectId} AND revision_id=${input.revisionId}`;
      if (previous) {
        if (previous.decision === input.decision && previous.contentHash === input.contentHash)
          return;
        return yield* conflict("The Markdown revision already has a decision.");
      }
      const current = lastState(yield* configuration(db, input.projectId));
      const revision = current.revisions.find(
        (item) => item.id === input.revisionId && item.contentHash === input.contentHash,
      );
      if (state.status === "unavailable" || current.status === "unavailable")
        return yield* conflict("Refresh and review the current Markdown version before deciding.");
      if (!revision)
        return yield* conflict(
          "This candidate is no longer current. Check published knowledge for a decision from another session and reload the latest file changes.",
        );
      const binding = yield* knowledgeProjectBinding(db, input.projectId);
      const scope = projectScope(revision.scope, binding.scope);
      const [baseline] = yield* db<{ version: number; kind: string }>`
      SELECT version,json_extract(content,'$.kind') AS kind FROM governance_asset
      WHERE project_scope=${scope} AND asset_key=${revision.key} AND version IS NOT NULL
      ORDER BY version DESC LIMIT 1`;
      if (
        (baseline?.version ?? 0) !== revision.baseVersion ||
        (baseline && baseline.kind !== "knowledge")
      )
        return yield* conflict(
          "The approved knowledge changed. Compare the current versions before deciding.",
        );
      if (input.decision === "approve") {
        const content = encodeContent(revision.content);
        const contentHash = digest(
          encodeJson([scope, revision.key, revision.baseVersion, content, revision.requiredCommit]),
        );
        const approvalId = "vault-" + digest(encodeJson([input.projectId, revision.id]));
        yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,required_commit,
        decision,version,status,proposed_by,decided_by,request_id,knowledge_project_id)
        VALUES(${approvalId},${scope},${revision.key},${revision.baseVersion},${content},${contentHash},${revision.requiredCommit},
          'approve',${revision.baseVersion + 1},'active','obsidian',${actor},NULL,${scope ? binding.knowledgeId : null})`;
      }
      yield* db`INSERT INTO knowledge_vault_decision(project_id,revision_id,content_hash,decision,owner,decided_at)
      VALUES(${input.projectId},${input.revisionId},${input.contentHash},${input.decision},${actor},${yield* Clock.currentTimeMillis})`;
    }),
  );
  return yield* syncKnowledgeVault(db, input.projectId);
}, protect);
