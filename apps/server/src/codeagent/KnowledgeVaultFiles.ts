// @effect-diagnostics nodeBuiltinImport:off -- Vault writes require no-follow opens and exclusive filesystem links.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { parseDocument, stringify } from "yaml";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  CodeAgentKnowledgeCategoriesByScope,
  CodeAgentKnowledgeContent,
  type CodeAgentKnowledgeCategory,
} from "@t3tools/contracts";

const ProjectDirectory = "项目知识";
export const GlobalDirectory = "通用知识";
const projectDescription = "项目说明.md";
const maxMarkdownBytes = 512 * 1024;
const categoryGroups: Record<CodeAgentKnowledgeCategory, string> = {
  "troubleshooting-sop": "问题排查",
  "verification-recovery": "验证与恢复",
  "domain-model": "模型与规则",
  "data-model": "模型与规则",
  "business-rule": "模型与规则",
  "system-boundary": "架构与集成",
  "integration-contract": "架构与集成",
  "acceptance-rule": "验收与运行",
  "design-decision": "架构与集成",
  operations: "验收与运行",
};
type Scope = "global" | "project";
type Metadata = Record<string, unknown>;
type Markdown = {
  readonly metadata: Metadata;
  readonly body: string;
  readonly raw: string;
};
export type VaultCard = {
  readonly scope: Scope;
  readonly key: string;
  readonly content: CodeAgentKnowledgeContent;
  readonly requiredCommit: string | null;
  readonly path: string;
  readonly markdown: Markdown;
  readonly digest: string;
};
export type VaultProject = {
  readonly projectId: string;
  readonly name: string;
  readonly path: string;
  readonly remotes: readonly string[];
  readonly markdown: Markdown;
};

export const digest = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
export const semanticDigest = (content: CodeAgentKnowledgeContent, requiredCommit: string | null) =>
  digest(
    JSON.stringify([
      content.body,
      content.source,
      content.capture?.category ?? null,
      content.capture?.applicability ?? null,
      content.capture?.decisionUse ?? null,
      content.capture?.reviewWhen ?? null,
      requiredCommit,
    ]),
  );

const errorCode = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error ? error.code : null;

class VaultFileError extends Schema.TaggedError<
  VaultFileError,
  { readonly brand: unique symbol }
>()("VaultFileError", { message: Schema.String }) {}
const isVaultFileError = Schema.is(VaultFileError);
export function fileError(error: unknown) {
  if (isVaultFileError(error)) return error.message;
  switch (errorCode(error)) {
    case "ENOENT":
      return "The knowledge directory is unavailable.";
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return "The host does not have permission to access the knowledge directory.";
    case "ENOTDIR":
      return "The knowledge path contains a file where a directory is needed.";
    case "ENOSPC":
      return "The knowledge directory is out of storage space.";
    default:
      return "The host could not access the knowledge directory.";
  }
}

async function statIfPresent(file: string) {
  try {
    return await NodeFSP.lstat(file);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

export async function openVaultRoot(
  folder: string,
  initialized: string | null,
  initializedIdentity: string | null,
  isDefault: boolean,
) {
  if (!NodePath.isAbsolute(folder) || folder.includes("\0"))
    throw new VaultFileError({ message: "Use an absolute directory path on the codeAgent host." });
  const entry = await statIfPresent(folder);
  if (entry === null && initialized === null) {
    const parent = await NodeFSP.realpath(NodePath.dirname(folder));
    if (isDefault && NodePath.dirname(folder) !== parent)
      throw new VaultFileError({ message: "The registered Git checkout path has changed." });
    const newFolder = NodePath.join(parent, NodePath.basename(folder));
    await NodeFSP.mkdir(newFolder).catch((error) => {
      if (errorCode(error) !== "EEXIST") throw error;
    });
  }
  const root = await NodeFSP.realpath(folder);
  if (initialized !== null && initialized !== root)
    throw new VaultFileError({
      message: "The knowledge directory resolves to a different location.",
    });
  const stat = await NodeFSP.lstat(root, { bigint: true });
  if (!stat.isDirectory())
    throw new VaultFileError({ message: "The knowledge path must be a directory." });
  const marker = NodePath.join(root, ".codeagent-vault-id");
  let identity = (await readRaw(marker))?.trim() ?? null;
  if (identity === null && initializedIdentity === null) {
    const created = NodeCrypto.randomUUID();
    try {
      await NodeFSP.writeFile(marker, created + "\n", { flag: "wx", mode: 0o600 });
      identity = created;
    } catch (error) {
      if (errorCode(error) === "EEXIST") identity = (await readRaw(marker))?.trim() ?? null;
    }
  }
  identity ??= stat.dev + ":" + stat.ino;
  if (initializedIdentity !== null && initializedIdentity !== identity)
    throw new VaultFileError({
      message: "The selected knowledge directory was replaced or is offline.",
    });
  if (isDefault && root !== folder)
    throw new VaultFileError({
      message: "The default knowledge directory redirects outside the Git checkout.",
    });
  return { root, identity };
}

function segments(relative: string) {
  const parts = relative.split("/");
  if (
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        part.includes("\\") ||
        part.includes("\0") ||
        (NodePath.sep === "\\" && part.includes(":")),
    )
  )
    throw new VaultFileError({ message: "A knowledge path is outside the selected directory." });
  return parts;
}

async function directory(root: string, parts: readonly string[], create: boolean) {
  if ((await NodeFSP.realpath(root)) !== root)
    throw new VaultFileError({ message: "The knowledge directory path changed." });
  let current = root;
  for (const part of parts) {
    current = NodePath.join(current, part);
    let stat = await statIfPresent(current);
    if (stat === null && create) {
      await NodeFSP.mkdir(current).catch((error) => {
        if (errorCode(error) !== "EEXIST") throw error;
      });
      stat = await NodeFSP.lstat(current);
    }
    if (stat === null) return null;
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new VaultFileError({
        message: "A knowledge folder must be a directory inside the selected root.",
      });
  }
  if ((await NodeFSP.realpath(current)) !== current)
    throw new VaultFileError({
      message: "A knowledge folder redirects outside the selected root.",
    });
  return current;
}

async function readRaw(file: string) {
  const stat = await statIfPresent(file);
  if (stat === null) return null;
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new VaultFileError({ message: "A knowledge file must be a regular Markdown file." });
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxMarkdownBytes)
      throw new VaultFileError({ message: "A knowledge file exceeds the supported size." });
    const buffer = Buffer.alloc(opened.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function parseMarkdown(raw: string): Markdown | null {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/u.exec(raw);
  if (!match) return null;
  try {
    const yaml = parseDocument(match[1]!);
    if (yaml.errors.length > 0) return null;
    const metadata: unknown = yaml.toJS({ maxAliasCount: 0 });
    return metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? { metadata: metadata as Metadata, body: match[2]!.trim(), raw }
      : null;
  } catch {
    return null;
  }
}

const renderMarkdown = (metadata: Metadata, body: string) =>
  "---\n" + stringify(metadata, { lineWidth: 0 }) + "---\n\n" + body + "\n";

const recoveryPattern = /^\.codeagent-replace-([a-f0-9-]{36})$/u;
const changedDuringSync = () =>
  new VaultFileError({
    message: "The Markdown changed during synchronization. Retry to review the edit.",
  });

async function installFile(source: string, target: string) {
  try {
    await NodeFSP.link(source, target);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") throw error;
    await NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
  }
}

async function recoverReplacement(folder: string, entry: string) {
  const journal = NodePath.join(folder, entry);
  const stat = await statIfPresent(journal);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return false;
  const original = NodePath.join(journal, "original");
  const raw = await readRaw(original);
  let conflict = false;
  if (raw !== null) {
    const description = await readRaw(NodePath.join(journal, "target"));
    const match = /^([a-f0-9]{64})\n([\s\S]+)$/u.exec(description ?? "");
    if (!match || segments(match[2]!).length !== 1 || !match[2]!.toLowerCase().endsWith(".md"))
      throw new VaultFileError({ message: "A previous knowledge write is waiting for recovery." });
    const target = NodePath.join(folder, match[2]!);
    try {
      await installFile(original, target);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      if (digest(raw) !== match[1]) {
        const fileName = nameOf(match[2]!.slice(0, -3));
        const nonce = recoveryPattern.exec(entry)![1]!.slice(0, 12);
        const copy = NodePath.join(folder, fileName + "-冲突-" + nonce + ".md");
        if ((await readRaw(copy)) !== raw) await installFile(original, copy);
        conflict = true;
      }
    }
  }
  for (const file of ["original", "replacement", "target"])
    await NodeFSP.rm(NodePath.join(journal, file), { force: true });
  await NodeFSP.rmdir(journal);
  return conflict;
}

async function recoverFolder(folder: string) {
  for (const entry of await NodeFSP.readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || !recoveryPattern.test(entry.name)) continue;
    const stat = await statIfPresent(NodePath.join(folder, entry.name));
    // A shared mounted vault can have an active writer from another host.
    if (!stat) continue;
    if (DateTime.toEpochMillis(DateTime.nowUnsafe()) - stat.mtimeMs <= 30_000)
      throw new VaultFileError({
        message: "A Markdown write is still in progress. Synchronization will retry.",
      });
    await recoverReplacement(folder, entry.name);
  }
}

async function replaceFile(root: string, relative: string, current: string | null, body: string) {
  if (current === body) return;
  if (Buffer.byteLength(body) > maxMarkdownBytes)
    throw new VaultFileError({ message: "A knowledge file exceeds the supported size." });
  const parts = segments(relative);
  const name = parts.pop()!;
  const dir = (await directory(root, parts, true))!;
  const file = NodePath.join(dir, name);
  const entry = ".codeagent-replace-" + NodeCrypto.randomUUID();
  const journal = NodePath.join(dir, entry);
  const replacement = NodePath.join(journal, "replacement");
  const original = NodePath.join(journal, "original");
  await NodeFSP.mkdir(journal, { mode: 0o700 });
  let preservedConflict = false;
  try {
    await NodeFSP.writeFile(replacement, body, { flag: "wx", mode: 0o600 });
    if (current !== null) {
      await NodeFSP.writeFile(NodePath.join(journal, "target"), digest(current) + "\n" + name, {
        flag: "wx",
        mode: 0o600,
      });
    }
    await directory(root, parts, false);
    if (current !== null) {
      await NodeFSP.rename(file, original);
      if ((await readRaw(original)) !== current) throw changedDuringSync();
    }
    await installFile(replacement, file);
  } catch (error) {
    if (errorCode(error) === "EEXIST") throw changedDuringSync();
    throw error;
  } finally {
    await directory(root, parts, false);
    preservedConflict = await recoverReplacement(dir, entry);
  }
  if (preservedConflict) throw changedDuringSync();
}

export function normalizedRemote(raw: string | null) {
  if (!raw) return null;
  const value = raw.trim();
  if (/^[a-z]:[\\/]/iu.test(value)) return null;
  const scp = /^(?:[^@\s/:]+@)?(\[[^\]]+\]|[^:/\s]+):([^/\s].*|\/[^/].*)$/u.exec(value);
  let url: URL;
  try {
    url = new URL(scp ? "ssh://" + scp[1] + "/" + scp[2]!.replace(/^\/+/, "") : value);
  } catch {
    return null;
  }
  if (!["ssh:", "https:", "http:", "git:"].includes(url.protocol) || !url.hostname) return null;
  const host = url.hostname.toLowerCase();
  const port =
    url.port &&
    !(url.protocol === "ssh:" && url.port === "22") &&
    !(url.protocol === "git:" && url.port === "9418")
      ? ":" + url.port
      : "";
  const remotePath = url.pathname.replace(/^\/+|\/+$/gu, "").replace(/\.git$/iu, "");
  if (!remotePath) return null;
  return host + port + "/" + (host === "github.com" ? remotePath.toLowerCase() : remotePath);
}

const nameOf = (value: string) =>
  Array.from(
    value
      .normalize("NFC")
      .replace(/[<>:"/\\|?*.\x00-\x1f]+/gu, "-")
      .trim(),
  )
    .slice(0, 44)
    .join("") || "知识";

async function availableName(root: string, base: string, name: string, id: string, suffix = "") {
  const directoryPath = await directory(root, segments(base), false);
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(name);
  if (
    !reserved &&
    (!directoryPath || !(await statIfPresent(NodePath.join(directoryPath, name + suffix))))
  )
    return base + "/" + name + suffix;
  const fallback = name + "-" + digest(id).slice(0, 12) + suffix;
  if (directoryPath && (await statIfPresent(NodePath.join(directoryPath, fallback))))
    throw new VaultFileError({
      message: "A knowledge path is already in use for this title and identifier.",
    });
  return base + "/" + fallback;
}

export const ownProjectPath = (root: string, id: string, name: string) =>
  availableName(root, ProjectDirectory, nameOf(name), id);

export async function discoverProjects(root: string): Promise<VaultProject[]> {
  const dir = await directory(root, [ProjectDirectory], false);
  if (!dir) return [];
  const records: VaultProject[] = [];
  for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const relative = ProjectDirectory + "/" + entry.name;
    const child = await directory(root, segments(relative), false);
    if (!child) continue;
    await recoverFolder(child);
    const raw = await readRaw(NodePath.join(child, projectDescription));
    const markdown = raw !== null ? parseMarkdown(raw) : null;
    const id = markdown?.metadata["codeagent-project"];
    if (!markdown || typeof id !== "string" || !id.trim() || id.length > 200) continue;
    const name = markdown.metadata.name;
    const remotes = Array.isArray(markdown.metadata.repositories)
      ? markdown.metadata.repositories.flatMap((repo: unknown) => {
          if (
            !repo ||
            typeof repo !== "object" ||
            !("remote" in repo) ||
            typeof repo.remote !== "string"
          )
            return [];
          const normalized = normalizedRemote(
            /^(?:\[[^\]]+\]|[^:/\s@]+)(?::\d+)?\//u.test(repo.remote)
              ? "https://" + repo.remote
              : repo.remote,
          );
          return normalized ? [normalized] : [];
        })
      : [];
    records.push({
      projectId: id,
      name: typeof name === "string" && name.trim() ? name.slice(0, 200) : entry.name,
      path: relative,
      remotes,
      markdown,
    });
  }
  return records.sort((a, b) => a.path.localeCompare(b.path));
}

const templateFields = {
  "codeagent-id": "替换为条目的稳定标识",
  decisionUse: "这个结论帮助决定什么",
  applicability: "何时适用",
  source: "来源及其版本或链接",
};

async function createCategoryFolders(root: string, base: string, scope: Scope) {
  const groups = new Set(
    CodeAgentKnowledgeCategoriesByScope[scope].map((type) => categoryGroups[type]),
  );
  for (const group of groups) await directory(root, [...segments(base), group], true);
}

export async function initializeVault(root: string) {
  await recoverFolder(root);
  await directory(root, [GlobalDirectory], true);
  await directory(root, [ProjectDirectory], true);
  const maintenance = (await directory(root, ["维护"], true))!;
  await recoverFolder(maintenance);
  const created = DateTime.formatIso(DateTime.nowUnsafe()).slice(0, 10);
  const guide = (body: string) =>
    renderMarkdown({ created, tags: ["工程知识库"], status: "active" }, body);
  const pages = [
    {
      file: "00 知识首页.md",
      text: guide(
        [
          "# 工程知识库",
          "在左侧文件树展开「通用知识」查阅跨项目的问题排查和验证方法。展开「项目知识」，在对应项目下查看模型与规则、架构与集成、验收与运行。",
          "新增项目卡前，在工作台登记本地仓库，再到生成的项目文件夹中操作。复制[知识卡模板](./维护/知识卡模板.md)到分类目录，填写新标识、来源、适用条件和正文。保存后可点「同步知识库」，在待审列表核对并批准。",
          "[目录、类别与维护方法](./维护/维护约定.md)",
        ].join("\n\n"),
      ),
    },
    {
      file: "维护/知识卡模板.md",
      text: renderMarkdown(
        {
          ...templateFields,
          scope: "project",
          category: "business-rule",
          created,
          tags: ["工程知识库"],
          status: "draft",
        },
        "# 替换为知识标题\n\n在这里写结论、判断步骤或业务规则。",
      ),
    },
    {
      file: "维护/维护约定.md",
      text: guide(
        [
          "# 维护约定",
          "一个文件记录一项可复用的结论、一条项目规则或一套排查步骤。编辑和改名时保留 codeagent-id；新增知识时填写新的稳定标识和实际创建日期。",
          "通用卡放入「通用知识」的相应分组，scope 填 global。类别可选 " +
            CodeAgentKnowledgeCategoriesByScope.global.join("、") +
            "。",
          "项目卡放入「项目知识」的对应项目及分组，scope 填 project。类别可选 " +
            CodeAgentKnowledgeCategoriesByScope.project.join("、") +
            "。",
          "需要时可在属性中增加 reviewWhen（何时重审）或 requiredCommit（适用的完整 Git 提交 SHA）。普通追加直接写入正文。",
          "在工作台审批后，codeAgent 保存正式版本并回写 Markdown；并发修改可在工作台对照。人工改动获批前，现有任务沿用之前的版本。",
          "[返回知识首页](../00%20知识首页.md)",
        ].join("\n\n"),
      ),
    },
  ];
  for (const page of pages) {
    if ((await statIfPresent(NodePath.join(root, page.file))) === null) {
      if (page.file === "00 知识首页.md")
        await createCategoryFolders(root, GlobalDirectory, "global");
      await replaceFile(root, page.file, null, page.text);
    }
  }
}

export async function writeProjectDescription(
  root: string,
  projectPath: string,
  project: { id: string; name: string },
  repositories: readonly { id: string; name: string; remote: string | null }[],
  existing: VaultProject | undefined,
) {
  const relative = projectPath + "/" + projectDescription;
  if (!existing) {
    const parts = segments(projectPath);
    const name = parts.pop()!;
    const parent = (await directory(root, parts, true))!;
    await NodeFSP.mkdir(NodePath.join(parent, name));
    await createCategoryFolders(root, projectPath, "project");
  }
  const previous: readonly unknown[] = Array.isArray(existing?.markdown.metadata.repositories)
    ? existing.markdown.metadata.repositories
    : [];
  const byId = new Map(repositories.map((repo) => [repo.id, repo]));
  const updated = previous.map((repo) => {
    if (!repo || typeof repo !== "object" || !("id" in repo) || typeof repo.id !== "string")
      return repo;
    const replacement = byId.get(repo.id);
    byId.delete(repo.id);
    return replacement ?? repo;
  });
  for (const repo of byId.values()) {
    if (repo.remote !== null && existing?.remotes.includes(repo.remote)) continue;
    updated.push(repo);
  }
  const metadata = {
    ...existing?.markdown.metadata,
    "codeagent-project": project.id,
    name: project.name,
    repositories: updated,
  };
  if (existing && JSON.stringify(metadata) === JSON.stringify(existing.markdown.metadata)) return;
  await replaceFile(
    root,
    relative,
    existing?.markdown.raw ?? null,
    renderMarkdown(metadata, existing?.markdown.body ?? "# " + project.name),
  );
}

const decodeKnowledge = Schema.decodeUnknownOption(CodeAgentKnowledgeContent);
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const keyPattern = /^[^\x00-\x1f\x7f]{1,200}$/u;
function cardFromMarkdown(markdown: Markdown, relative: string, scope: Scope): VaultCard | string {
  const { metadata: meta, body } = markdown;
  const key = meta["codeagent-id"];
  const placeholder = Object.entries(templateFields).find(
    ([field, example]) => meta[field] === example,
  );
  if (placeholder) return `Replace the template value in ${placeholder[0]}.`;
  if (typeof key !== "string" || !keyPattern.test(key) || key !== key.trim())
    return "Set codeagent-id to a unique, stable identifier.";
  if (meta.scope !== scope) return `Set scope to ${scope} for this folder.`;
  const requiredCommit = meta.requiredCommit ?? null;
  if (
    requiredCommit !== null &&
    (typeof requiredCommit !== "string" || !commit.test(requiredCommit))
  )
    return "Use a full 40- or 64-character lowercase Git SHA for requiredCommit, or omit the field.";
  const validCategories: readonly unknown[] = CodeAgentKnowledgeCategoriesByScope[scope];
  if (!validCategories.includes(meta.category)) return `Use a valid ${scope} category.`;
  const capture =
    meta["codeagent-legacy"] === true &&
    meta.applicability === undefined &&
    meta.decisionUse === undefined
      ? undefined
      : {
          category: meta.category,
          applicability: meta.applicability,
          decisionUse: meta.decisionUse,
          ...(meta.reviewWhen ? { reviewWhen: meta.reviewWhen } : {}),
        };
  const content = decodeKnowledge({
    kind: "knowledge",
    body,
    source: meta.source,
    ...(capture ? { capture } : {}),
  });
  if (content._tag === "None")
    return "Check the body, source, applicability, and decisionUse fields.";
  return {
    scope,
    key,
    path: relative,
    content: content.value,
    requiredCommit,
    markdown,
    digest: semanticDigest(content.value, requiredCommit),
  };
}

export async function scanCards(root: string, base: string, scope: Scope) {
  const cards: VaultCard[] = [];
  let invalid = 0;
  const issues: string[] = [];
  function report(path: string, reason: string) {
    invalid++;
    if (issues.length < 8) issues.push(`${path}: ${reason}`);
  }
  async function walk(relative: string, depth: number) {
    if (depth > 16)
      throw new VaultFileError({ message: "Knowledge folders are nested too deeply." });
    const folder = await directory(root, segments(relative), false);
    if (!folder) return;
    await recoverFolder(folder);
    for (const entry of await NodeFSP.readdir(folder, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === projectDescription) continue;
      const child = relative + "/" + entry.name;
      if (entry.isDirectory()) {
        await walk(child, depth + 1);
      } else if (entry.name.toLowerCase().endsWith(".md")) {
        if (entry.isSymbolicLink()) {
          report(child, "Use a regular Markdown file.");
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          const raw = await readRaw(NodePath.join(folder, entry.name));
          const markdown = raw === null ? null : parseMarkdown(raw);
          if (!markdown || !("codeagent-id" in markdown.metadata)) {
            if (raw?.includes("codeagent-id:"))
              report(child, "Check the YAML front matter and codeagent-id.");
            continue;
          }
          const card = cardFromMarkdown(markdown, child, scope);
          if (typeof card === "string") report(child, card);
          else cards.push(card);
        } catch (error) {
          if (!isVaultFileError(error)) throw error;
          report(child, error.message);
        }
      }
    }
  }
  await walk(base, 0);
  return { cards: cards.sort((a, b) => a.path.localeCompare(b.path)), invalid, issues };
}

export async function writeCard(
  root: string,
  base: string,
  released: Pick<VaultCard, "scope" | "key" | "content" | "requiredCommit"> & { version: number },
  previous: VaultCard | undefined,
  created: string,
  approvedTitle?: string,
) {
  const { scope, key, content, version, requiredCommit } = released;
  const fallback = CodeAgentKnowledgeCategoriesByScope[scope][0];
  const category = content.capture?.category ?? fallback;
  const title = approvedTitle?.trim() || content.body.split("\n", 1)[0]!.replace(/^#{1,6}\s+/u, "");
  const relative =
    previous?.path ??
    (await availableName(root, base + "/" + categoryGroups[category], nameOf(title), key, ".md"));
  const metadata = {
    ...previous?.markdown.metadata,
    "codeagent-id": key,
    scope,
    category,
    applicability: content.capture?.applicability,
    decisionUse: content.capture?.decisionUse,
    source: content.source,
    requiredCommit: requiredCommit ?? undefined,
    reviewWhen: content.capture?.reviewWhen,
    created: previous?.markdown.metadata.created ?? created,
    tags: previous?.markdown.metadata.tags ?? [],
    status: "approved",
    "codeagent-version": version,
    "codeagent-legacy": content.capture ? undefined : true,
  };
  if (
    previous?.digest === semanticDigest(content, requiredCommit) &&
    previous.markdown.metadata["codeagent-version"] === version &&
    previous.markdown.metadata.status === "approved"
  )
    return relative;
  await replaceFile(
    root,
    relative,
    previous?.markdown.raw ?? null,
    renderMarkdown(metadata, content.body),
  );
  return relative;
}
