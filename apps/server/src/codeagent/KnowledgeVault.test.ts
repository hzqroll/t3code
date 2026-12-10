// @effect-diagnostics nodeBuiltinImport:off -- These fixtures use real checkouts and filesystem renames.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";
import { stringify } from "yaml";
import * as Database from "./Database.ts";
import { captureAssetSnapshot, readGovernanceBaseline } from "./GovernanceBaseline.ts";
import * as Vault from "./KnowledgeVault.ts";
import { knowledgeProjectScope } from "./KnowledgeVaultScope.ts";

const git = NodeUtil.promisify(NodeChildProcess.execFile);
const run = <A>(action: () => Promise<A>) => Effect.promise(action);
const createRepository = (folder: string, origin: string) =>
  run(async () => {
    await NodeFSP.mkdir(folder);
    const command = (...args: string[]) => git("git", args, { cwd: folder });
    await command("init", "-b", "main");
    await command(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    );
    await command("remote", "add", "origin", origin);
  });
const markdown = (metadata: Record<string, unknown>, body: string) =>
  "---\n" + stringify(metadata) + "---\n\n" + body + "\n";
const card = (scope: "global" | "project", key: string, category: string, body: string) =>
  markdown(
    {
      "codeagent-id": key,
      scope,
      category,
      applicability: "During acceptance",
      decisionUse: "Choose the check",
      source: "Engineering record",
      created: "2026-12-05",
      tags: ["engineering"],
      status: "approved",
      "codeagent-version": 99,
    },
    body,
  );

it.live(
  "reviews real Markdown before it enters governance, isolates projects and preserves concurrent edits",
  () =>
    Effect.gen(function* () {
      const filesystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scratch = yield* filesystem.realPath(yield* filesystem.makeTempDirectoryScoped());
      const root = path.join(scratch, "工程知识库");
      const repo = path.join(scratch, "checkout");
      const otherRepo = path.join(scratch, "other");
      const forgedRepo = path.join(scratch, "forged");
      const rootLayer = Database.layerAt(path.join(scratch, "state"));
      yield* createRepository(repo, "git@github.com:Example/Shared.git");
      yield* createRepository(otherRepo, "https://github.com/example/private.git");
      yield* createRepository(forgedRepo, "https://github.com/example/unrelated.git");

      yield* Effect.gen(function* () {
        const db = yield* Database.Database;
        yield* db`INSERT INTO development_project VALUES('local','Same'),('isolated','Same')`;
        const configured = yield* Vault.configureKnowledgeVault(
          db,
          { projectId: "local", path: root },
          "owner",
        );
        expect(configured.rootPath).toBe(root);
        expect(configured.status).toBe("ready");
        const write = (relative: string, value: string) =>
          run(async () => {
            const target = path.join(root, relative);
            await NodeFSP.mkdir(path.dirname(target), { recursive: true });
            await NodeFSP.writeFile(target, value);
          });
        const template = yield* filesystem.readFileString(path.join(root, "维护/知识卡模板.md"));
        yield* write("通用知识/template.md", template.replace("scope: project", "scope: global"));
        yield* write(
          "通用知识/short-commit.md",
          card("global", "sample", "verification-recovery", "Check the receipt").replace(
            "scope: global",
            "scope: global\nrequiredCommit: abc1234",
          ),
        );
        const skipped = yield* Vault.syncKnowledgeVault(db, "local");
        expect(skipped.status).toBe("ready");
        expect(skipped.revisions).toHaveLength(0);
        expect(skipped.detail).toContain(
          "通用知识/template.md: Replace the template value in codeagent-id",
        );
        expect(skipped.detail).toContain(
          "通用知识/short-commit.md: Use a full 40- or 64-character",
        );
        yield* filesystem.remove(path.join(root, "通用知识/template.md"));
        yield* filesystem.remove(path.join(root, "通用知识/short-commit.md"));
        for (const [id, name] of [
          ["old", "Old"],
          ["alternative", "Alternative"],
        ]) {
          yield* write(
            "项目知识/" + name + "/项目说明.md",
            markdown(
              {
                "codeagent-project": id,
                name: "Same",
                repositories: [{ remote: "https://github.com/example/shared" }],
              },
              "# Existing project",
            ),
          );
        }
        const categories = [
          "domain-model",
          "data-model",
          "business-rule",
          "system-boundary",
          "integration-contract",
          "acceptance-rule",
          "design-decision",
          "operations",
        ];
        for (const [index, category] of categories.entries()) {
          yield* write(
            "项目知识/Old/card-" + index + ".md",
            card("project", "project-" + index, category, "Project note " + index),
          );
        }
        yield* write(
          "项目知识/Alternative/other.md",
          card("project", "other", "operations", "Other project note"),
        );
        for (const index of [0, 1, 2]) {
          yield* write(
            "通用知识/card-" + index + ".md",
            card(
              "global",
              "global-" + index,
              index === 0 ? "troubleshooting-sop" : "verification-recovery",
              "Global note " + index,
            ),
          );
        }
        yield* db`INSERT INTO development_repository VALUES('repo','local',1,'Shared',${repo},'main')`;
        const ambiguous = yield* Vault.syncKnowledgeVault(db, "local");
        expect(ambiguous.bindingCandidates.map((item) => item.projectId).sort()).toEqual([
          "alternative",
          "old",
        ]);
        expect(ambiguous.revisions).toHaveLength(3);
        expect(ambiguous.available).toHaveLength(0);
        const selected = yield* Vault.bindKnowledgeProject(
          db,
          {
            projectId: "local",
            knowledgeProjectId: "old",
          },
          "owner",
        );
        expect(selected.revisions).toHaveLength(11);
        const first = selected.revisions.find((revision) => revision.key === "project-2")!;
        const approve = (revision: typeof first) =>
          Vault.decideKnowledgeRevision(
            db,
            {
              projectId: "local",
              revisionId: revision.id,
              contentHash: revision.contentHash,
              decision: "approve",
            },
            "owner",
          );
        const adopted = yield* Effect.all([approve(first), approve(first)], { concurrency: 2 });
        expect(adopted.map((state) => state.available[0]?.version)).toEqual([1, 1]);
        for (const global of selected.revisions.filter((revision) => revision.scope === "global"))
          yield* approve(global);
        expect((yield* Vault.syncKnowledgeVault(db, "local")).revisions).toHaveLength(7);
        yield* db`INSERT INTO owner_session_grant VALUES('owner','owner','global',9999999999999,NULL)`;
        yield* db`INSERT INTO development_request VALUES('request','local','Work',1)`;
        yield* db`INSERT INTO development_route VALUES('request',1,'full','repo','',1,'owner','owner')`;
        yield* captureAssetSnapshot(db, "request", 1, "local", 1, "owner", "Initial snapshot");
        const initial = (yield* readGovernanceBaseline(db, "request", 1)).entries.find(
          (entry) => entry.key === "project-2",
        );
        expect(initial?.version).toBe(1);

        const original = path.join(root, first.path);
        const renamed = path.join(root, "项目知识/Old/renamed.md");
        yield* run(() => NodeFSP.rename(original, renamed));
        const clean = yield* Vault.syncKnowledgeVault(db, "local");
        expect(clean.available.find((entry) => entry.key === "project-2")?.path).toContain(
          "renamed.md",
        );
        expect(clean.revisions.some((revision) => revision.key === "project-2")).toBe(false);
        yield* run(() => NodeFSP.appendFile(renamed, "\nHuman addition.\n"));
        const draft = (yield* Vault.syncKnowledgeVault(db, "local")).revisions.find(
          (item) => item.key === "project-2",
        )!;
        expect(draft.kind).toBe("revision");
        const updated = JSON.stringify({ ...first.content, body: "Workbench update." });
        yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,
        decision,version,status,proposed_by,decided_by,request_id)
        VALUES('workbench','local','project-2',1,${updated},${"a".repeat(64)},'approve',2,'active','owner','owner','request')`;
        const concurrent = yield* Vault.syncKnowledgeVault(db, "local");
        const difference = concurrent.revisions.find((item) => item.key === "project-2")!;
        expect(difference.kind).toBe("conflict");
        expect(difference.approved?.content.body).toBe("Workbench update.");
        expect(yield* run(() => NodeFSP.readFile(renamed, "utf8"))).toContain("Human addition.");
        expect((yield* approve(draft).pipe(Effect.flip)).reason).toBe("stale-revision");
        const accepted = yield* approve(difference);
        expect(accepted.available.find((entry) => entry.key === "project-2")?.version).toBe(3);
        expect(
          (yield* readGovernanceBaseline(db, "request", 1)).entries.find(
            (entry) => entry.key === "project-2",
          )?.version,
        ).toBe(1);
        yield* db`INSERT INTO development_route VALUES('request',2,'full','repo','',2,'owner','owner')`;
        yield* captureAssetSnapshot(db, "request", 2, "local", 1, "owner", "New snapshot");
        expect(
          (yield* readGovernanceBaseline(db, "request", 2)).entries.find(
            (entry) => entry.key === "project-2",
          )?.version,
        ).toBe(3);

        yield* db`INSERT INTO development_repository VALUES('other','isolated',1,'Other',${otherRepo},'main')`;
        const isolated = yield* Vault.configureKnowledgeVault(
          db,
          { projectId: "isolated", path: root },
          "owner",
        );
        expect(isolated.available.map((entry) => entry.key)).toEqual([
          "global-0",
          "global-1",
          "global-2",
        ]);
        expect(isolated.revisions).toHaveLength(0);
        const outside = path.join(scratch, "outside.md");
        const outsideText = card("global", "outside", "troubleshooting-sop", "Outside");
        yield* run(() => NodeFSP.writeFile(outside, outsideText));
        yield* run(() => NodeFSP.symlink(outside, path.join(root, "通用知识/redirected.md")));
        expect(
          (yield* Vault.syncKnowledgeVault(db, "local")).revisions.some(
            (item) => item.key === "outside",
          ),
        ).toBe(false);
        expect(yield* run(() => NodeFSP.readFile(outside, "utf8"))).toBe(outsideText);

        yield* run(() => NodeFSP.unlink(renamed));
        const deleted = yield* Vault.syncKnowledgeVault(db, "local");
        expect(deleted.available.find((entry) => entry.key === "project-2")).toMatchObject({
          version: 3,
          path: null,
        });
        expect(yield* filesystem.exists(renamed)).toBe(false);
        expect(
          (yield* Vault.getKnowledgeVault(db, "local")).available.find(
            (entry) => entry.key === "project-2",
          )?.path,
        ).toBeNull();

        yield* run(() => NodeFSP.rm(path.join(root, "项目知识/Alternative"), { recursive: true }));
        yield* db`INSERT INTO development_project VALUES('matched','Different name'),('forged','Unrelated')`;
        yield* db`INSERT INTO development_repository VALUES('matched-repo','matched',1,'Shared',${repo},'main')`;
        const matched = yield* Vault.configureKnowledgeVault(
          db,
          { projectId: "matched", path: root },
          "owner",
        );
        expect(matched.bindingCandidates).toEqual([]);
        expect(matched.revisions.find((item) => item.key === "project-0")?.path).toContain("/Old/");
        expect(matched.revisions.some((item) => item.key === "project-2")).toBe(false);
        expect(matched.available.find((item) => item.key === "project-2")?.version).toBe(3);
        yield* db`INSERT INTO development_request VALUES('later-request','matched','Work',3)`;
        yield* db`INSERT INTO development_route VALUES('later-request',1,'full','matched-repo','',3,'owner','owner')`;
        yield* captureAssetSnapshot(db, "later-request", 1, "matched", 1, "owner", "Same project");
        expect(
          (yield* readGovernanceBaseline(db, "later-request", 1)).entries.find(
            (item) => item.key === "project-2",
          )?.version,
        ).toBe(3);

        yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,
          decision,version,status,proposed_by,decided_by)
          VALUES('own-asset','matched','own-knowledge',0,'{"kind":"knowledge","body":"Own approved note","source":"Record"}',
            ${"d".repeat(64)},'approve',1,'active','owner','owner')`;
        yield* write(
          "项目知识/Alternative/项目说明.md",
          markdown(
            {
              "codeagent-project": "alternative",
              name: "Alternative",
              repositories: [{ remote: "https://github.com/example/shared" }],
            },
            "# Additional match",
          ),
        );
        const awaitingSelection = yield* Vault.syncKnowledgeVault(db, "matched");
        expect(awaitingSelection.bindingCandidates.map((item) => item.projectId).sort()).toEqual([
          "alternative",
          "old",
        ]);
        expect(
          awaitingSelection.available
            .filter((item) => item.scope === "project")
            .map((item) => item.key),
        ).toEqual(["own-knowledge"]);
        expect(yield* knowledgeProjectScope(db, "matched")).toBe("matched");
        expect(
          (yield* readGovernanceBaseline(db, "later-request", 1)).entries.find(
            (item) => item.key === "project-2",
          )?.version,
        ).toBe(3);

        const rebound = yield* Vault.bindKnowledgeProject(
          db,
          {
            projectId: "matched",
            knowledgeProjectId: "old",
          },
          "owner",
        );
        expect(rebound.bindingCandidates).toEqual([]);
        expect(rebound.available.find((item) => item.key === "project-2")?.version).toBe(3);
        expect(yield* knowledgeProjectScope(db, "matched")).toBe("local");

        yield* write(
          "项目知识/Old/项目说明.md",
          markdown(
            {
              "codeagent-project": "old",
              name: "Same",
              repositories: [
                { remote: "https://github.com/example/shared" },
                { remote: "https://github.com/example/unrelated" },
              ],
            },
            "# Edited project description",
          ),
        );
        yield* db`INSERT INTO development_repository VALUES('forged-repo','forged',1,'Unrelated',${forgedRepo},'main')`;
        const forged = yield* Vault.configureKnowledgeVault(
          db,
          { projectId: "forged", path: root },
          "owner",
        );
        expect(forged.available.map((item) => item.scope)).toEqual(["global", "global", "global"]);
        expect(forged.revisions.some((item) => item.scope === "project")).toBe(false);
        expect(forged.detail).toContain("could not be verified");

        const recover = (target: string, original: string, expected: string) =>
          run(async () => {
            const folder = path.join(
              root,
              "通用知识",
              ".codeagent-replace-" + NodeCrypto.randomUUID(),
            );
            await NodeFSP.mkdir(folder);
            await NodeFSP.writeFile(path.join(folder, "original"), original);
            const digest = NodeCrypto.createHash("sha256").update(expected).digest("hex");
            await NodeFSP.writeFile(path.join(folder, "target"), digest + "\n" + target);
            await NodeFSP.utimes(folder, 0, 0);
            return folder;
          });
        const recovered = card("global", "recovered", "troubleshooting-sop", "Recovered Markdown");
        const interrupted = yield* recover("recovered.md", recovered, recovered);
        const before = card("global", "racing", "troubleshooting-sop", "Original baseline");
        const moved = card("global", "racing", "troubleshooting-sop", "First edit");
        const later = card("global", "racing", "troubleshooting-sop", "Second edit");
        const contested = yield* recover("racing.md", moved, before);
        yield* write("通用知识/racing.md", later);
        const reconciled = yield* Vault.syncKnowledgeVault(db, "local");
        expect(reconciled.revisions.find((item) => item.key === "recovered")?.content.body).toBe(
          "Recovered Markdown",
        );
        const racing = reconciled.revisions.filter((item) => item.key === "racing");
        expect(racing.map((item) => item.content.body).sort()).toEqual([
          "First edit",
          "Second edit",
        ]);
        expect(racing.some((item) => item.path.includes("-冲突-"))).toBe(true);
        expect(
          yield* run(() => NodeFSP.readFile(path.join(root, "通用知识/racing.md"), "utf8")),
        ).toBe(later);
        expect(yield* filesystem.exists(interrupted)).toBe(false);
        expect(yield* filesystem.exists(contested)).toBe(false);
      }).pipe(Effect.provide(rootLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("upgrades a legacy vault and resolves the default from an existing repository", () =>
  Effect.gen(function* () {
    const filesystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scratch = yield* filesystem.realPath(yield* filesystem.makeTempDirectoryScoped());
    const repo = path.join(scratch, "repo");
    const stateFolder = path.join(scratch, "state");
    yield* createRepository(repo, "https://github.com/example/repo");

    yield* Effect.scoped(
      Effect.gen(function* () {
        const db = yield* Database.Database;
        yield* db`ALTER TABLE knowledge_vault_project DROP COLUMN initialized_identity`;
        yield* db`ALTER TABLE knowledge_vault_project DROP COLUMN binding_confirmed`;
        yield* db`ALTER TABLE knowledge_vault_repository DROP COLUMN version`;
        yield* db`INSERT INTO development_project VALUES('p','Project')`;
        yield* db`INSERT INTO development_repository VALUES('r','p',2,'Repo',${repo},'main')`;
        yield* db`INSERT INTO knowledge_vault_repository VALUES('r',${repo},NULL)`;
      }).pipe(Effect.provide(Database.layerAt(stateFolder))),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const db = yield* Database.Database;
        const state = yield* Vault.syncKnowledgeVault(db, "p");
        expect(state.rootPath).toBe(path.join(repo, "工程知识库"));
        expect(state.status).toBe("ready");
      }).pipe(Effect.provide(Database.layerAt(stateFolder))),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "fixes the default after the first valid checkout and retries an offline release after restarting",
  () =>
    Effect.gen(function* () {
      const filesystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scratch = yield* filesystem.realPath(yield* filesystem.makeTempDirectoryScoped());
      const invalidRepo = path.join(scratch, "broken");
      const repo = path.join(scratch, "repo");
      const another = path.join(scratch, "another");
      const root = path.join(repo, "工程知识库");
      const offline = path.join(repo, "offline");
      const stateFolder = path.join(scratch, "state");
      yield* filesystem.makeDirectory(invalidRepo);
      yield* createRepository(repo, "https://github.com/example/repo");
      yield* createRepository(another, "https://github.com/example/another");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database.Database;
          yield* db`INSERT INTO development_project VALUES('p','Project')`;
          yield* db`INSERT INTO development_repository VALUES('bad','p',1,'Broken',${invalidRepo},'main')`;
          expect((yield* Vault.syncKnowledgeVault(db, "p")).status).toBe(
            "waiting-for-project-directory",
          );
          expect(yield* filesystem.exists(path.join(invalidRepo, "工程知识库"))).toBe(false);
          yield* db`INSERT INTO development_repository VALUES('good','p',1,'Good',${repo},'main')`;
          expect((yield* Vault.syncKnowledgeVault(db, "p")).rootPath).toBe(root);
          yield* db`INSERT INTO development_repository VALUES('second','p',1,'Second',${another},'main')`;
          expect((yield* Vault.syncKnowledgeVault(db, "p")).rootPath).toBe(root);
          const content = JSON.stringify({
            kind: "knowledge",
            body: "# 发布核对\n\nInitial",
            source: "Record",
          });
          yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,
        decision,version,status,proposed_by,decided_by) VALUES('asset','p','release',0,${content},
        ${"a".repeat(64)},'approve',1,'active','owner','owner')`;
          yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,
        decision,version,status,proposed_by,decided_by) VALUES('collision','p','release-two',0,${content},
        ${"c".repeat(64)},'approve',1,'active','owner','owner')`;
          const published = yield* Vault.syncKnowledgeVault(db, "p");
          expect(published.available[0]?.path).toBe("项目知识/Project/模型与规则/发布核对.md");
          expect(published.available[1]?.path).toMatch(
            /^项目知识\/Project\/模型与规则\/发布核对-[a-f0-9]{12}\.md$/u,
          );
          yield* run(() => NodeFSP.rename(root, offline));
          yield* run(() => NodeFSP.mkdir(root));
          const update = JSON.stringify({
            kind: "knowledge",
            body: "Restored after review",
            source: "Record",
          });
          yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,
        decision,version,status,proposed_by,decided_by) VALUES('restored','p','release',1,${update},
        ${"b".repeat(64)},'approve',2,'active','owner','owner')`;
          const pending = yield* Vault.syncKnowledgeVault(db, "p");
          expect(pending.status).toBe("unavailable");
          expect(pending.available[0]?.version).toBe(2);
          expect(yield* run(() => NodeFSP.readdir(root))).toEqual([]);
        }).pipe(Effect.provide(Database.layerAt(stateFolder))),
      );

      yield* run(() => NodeFSP.rmdir(root));
      yield* run(() => NodeFSP.rename(offline, root));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database.Database;
          yield* Vault.syncKnowledgeVaults(db);
          const state = yield* Vault.getKnowledgeVault(db, "p");
          expect(state.status).toBe("ready");
          expect(state.available[0]?.version).toBe(2);
          const published = yield* run(() =>
            NodeFSP.readFile(path.join(root, state.available[0]!.path!), "utf8"),
          );
          expect(published).toContain("Restored after review");
          expect(published).toContain("codeagent-version: 2");
          expect(state.revisions).toHaveLength(0);
        }).pipe(Effect.provide(Database.layerAt(stateFolder))),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("migrates route-linked governance evidence before accepting route-free knowledge", () =>
  Effect.gen(function* () {
    const filesystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* filesystem.realPath(yield* filesystem.makeTempDirectoryScoped());
    const setup = Effect.gen(function* () {
      const db = yield* Database.Database;
      yield* db`INSERT INTO development_project VALUES('migration','Migration')`;
      yield* db`INSERT INTO owner_session_grant VALUES('owner','owner','global',9999999999999,NULL)`;
      yield* db`INSERT INTO development_request VALUES('legacy','migration','Approved work',1)`;
      yield* db`INSERT INTO development_route VALUES('legacy',1,'full',NULL,'',1,'owner','owner')`;
      yield* db`INSERT INTO development_attempt(id,request_id,kind,route_version,profile_id,instance_id,model,policy_id)
        VALUES('author','legacy','author',1,'fixture','fixture','fixture','fixture')`;
      yield* db`INSERT INTO development_check(command_id,attempt_id,round,payload,boot)
        VALUES('check','author',1,'{}','{}')`;
      yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,
        decision,version,status,proposed_by,decided_by,request_id)
        VALUES('legacy-asset','migration','old',0,'{"kind":"knowledge","body":"Prior proof","source":"Record"}',
          ${"a".repeat(64)},'approve',1,'active','owner','owner','legacy')`;
      yield* captureAssetSnapshot(db, "legacy", 1, "migration", 1, "owner", "Initial");
      yield* db`INSERT INTO governance_use VALUES('legacy',1,1,'legacy-asset','commit','artifact','check')`;
      yield* db`INSERT INTO governance_comparison VALUES('legacy-asset','check',1,'Prior example',1,1,2)`;
    });
    yield* Effect.scoped(setup.pipe(Effect.provide(Database.layerAt(state))));
    yield* run(async () => {
      const sqlite = await import("node:sqlite");
      const old = new sqlite.DatabaseSync(path.join(state, "codeagent", "workbench.sqlite"));
      try {
        old.exec(`PRAGMA foreign_keys=OFF;
          CREATE TABLE prior_asset(
            id TEXT PRIMARY KEY, project_scope TEXT NOT NULL, asset_key TEXT NOT NULL, base_version INTEGER NOT NULL,
            content TEXT NOT NULL, content_hash TEXT NOT NULL, required_commit TEXT, decision TEXT, note TEXT,
            version INTEGER, status TEXT NOT NULL, proposed_by TEXT NOT NULL, decided_by TEXT,
            request_id TEXT NOT NULL REFERENCES development_request, UNIQUE(project_scope,asset_key,version)
          );
          INSERT INTO prior_asset SELECT id,project_scope,asset_key,base_version,content,content_hash,required_commit,decision,note,version,status,proposed_by,decided_by,request_id FROM governance_asset;
          DROP TABLE governance_asset;
          ALTER TABLE prior_asset RENAME TO governance_asset;`);
      } finally {
        old.close();
      }
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const db = yield* Database.Database;
        expect(yield* db`PRAGMA foreign_key_check`).toHaveLength(0);
        expect(yield* db`SELECT proposal_id FROM governance_comparison`).toEqual([
          { proposal_id: "legacy-asset" },
        ]);
        const baseline = yield* readGovernanceBaseline(db, "legacy", 1);
        expect(baseline.entries.map((entry) => entry.key)).toEqual(["old"]);
        expect(baseline.uses[0]?.receiptId).toBe("check");
        yield* db`INSERT INTO governance_asset(id,project_scope,asset_key,base_version,content,content_hash,
        decision,version,status,proposed_by,decided_by)
        VALUES('portable','migration','new',0,'{"kind":"knowledge","body":"New proof","source":"Record"}',
          ${"b".repeat(64)},'approve',1,'active','owner','owner')`;
        expect(
          (yield* Vault.getKnowledgeVault(db, "migration")).available.map((entry) => entry.key),
        ).toEqual(["new", "old"]);
      }).pipe(Effect.provide(Database.layerAt(state))),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
