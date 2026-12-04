export type StageRole = "author" | "reviewer";
export const ROLE_THREAD_PREFIX = "workflow:codeagent:";
export const DEVELOPMENT_THREAD_PREFIX = ROLE_THREAD_PREFIX + "development:";
export const DEVELOPMENT_AUTHOR_PREFIX = DEVELOPMENT_THREAD_PREFIX + "author:";
export const REVIEW_BROWSER_TOOLS = ["preview_open", "preview_act", "preview_snapshot"] as const;

export function authorWorktreePermissions(workspace: string, repository: string) {
  return {
    ":minimal": "read",
    [workspace]: "write",
    [workspace + "/.git"]: "read",
    [repository]: "read",
  } as const;
}

export interface RoleIsolation {
  readonly role: StageRole;
  readonly executable: string;
  readonly workspace: string;
  readonly home: string;
  readonly hostAccount?: { readonly home: string; readonly codexHome: string } | undefined;
  readonly temporary: string;
  readonly modelProxyPort?: number | undefined;
  readonly hostPort?: number | undefined;
}

// Seatbelt applies these rules to the provider and every subprocess it starts.
export function seatbeltPolicy(profile: RoleIsolation): string {
  const path = (value: string) => {
    if (!value.startsWith("/") || /[\u0000-\u001f]/u.test(value))
      throw new Error("Invalid isolation path");
    return '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
  };
  const ports = [profile.modelProxyPort, profile.hostPort].filter(
    (p): p is number => p !== undefined,
  );
  if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535))
    throw new Error("Invalid isolation port");
  return (
    [
      "(version 1)",
      "(deny default)",
      "(allow process-fork)",
      "(allow sysctl-read)",
      "(allow signal (target self))",
      // Codex reads its managed configuration through CFPreferences before starting a turn.
      '(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))',
      '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))',
      '(allow file-read* (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/bin") (subpath "/usr/bin") (subpath "/Library/Apple") (literal "/") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/null") (literal "/private/etc/localtime") (subpath "/private/etc/ssl"))',
      '(allow file-write* (literal "/dev/null"))',
      "(allow file-read-metadata)",
      "(allow process-exec (literal " +
        path(profile.executable) +
        ') (subpath "/bin") (subpath "/usr/bin"))',
      "(allow file-read* (literal " +
        path(profile.executable) +
        ") (subpath " +
        path(profile.workspace) +
        ") (subpath " +
        path(profile.home) +
        ") (subpath " +
        path(profile.temporary) +
        "))",
      "(allow file-write* (subpath " +
        path(profile.home) +
        ") (subpath " +
        path(profile.temporary) +
        "))",
      ...(profile.role === "author"
        ? ["(allow file-write* (subpath " + path(profile.workspace) + "))"]
        : []),
      ...ports.map((port) => '(allow network-outbound (remote tcp "localhost:' + port + '"))'),
    ].join("\n") + "\n"
  );
}

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

// The signed-in app-server owns the model login. Its native file and network permissions
// apply to commands run by the model independently from the server's own account access.
function nativeRoleArguments(profile: RoleIsolation): string[] {
  const files =
    '{ ":minimal" = "read", ' +
    JSON.stringify(profile.workspace) +
    " = " +
    JSON.stringify(profile.role === "author" ? "write" : "read") +
    " }";
  return [
    'default_permissions="codeagent-role"',
    "permissions.codeagent-role.filesystem=" + files,
    "permissions.codeagent-role.network.enabled=false",
    'approval_policy="never"',
    'shell_environment_policy.inherit="none"',
    "project_doc_max_bytes=0",
    "project_root_markers=[]",
    "features.shell_tool=false",
    "features.hooks=false",
    "features.multi_agent=false",
    "apps._default.enabled=false",
    'web_search="disabled"',
  ].flatMap((argument) => ["-c", argument]);
}

export function roleLauncher(profile: RoleIsolation, policyFile: string): string {
  const env = [
    "PATH=/usr/bin:/bin",
    "LANG=en_US.UTF-8",
    "TERM=dumb",
    "HOME=" + (profile.hostAccount?.home ?? profile.home),
    "CODEX_HOME=" + (profile.hostAccount?.codexHome ?? profile.home),
    "TMPDIR=" + profile.temporary,
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_TERMINAL_PROMPT=0",
    ...(profile.modelProxyPort
      ? ["HTTPS_PROXY=http://127.0.0.1:" + profile.modelProxyPort, "NO_PROXY=127.0.0.1,localhost"]
      : []),
  ];
  return (
    "#!/bin/sh\nset -eu\ncd " +
    quote(profile.workspace) +
    "\nexec /usr/bin/env -i " +
    env.map(quote).join(" ") +
    " " +
    (profile.hostAccount
      ? [profile.executable, ...nativeRoleArguments(profile)]
      : ["/usr/bin/sandbox-exec", "-f", policyFile, profile.executable]
    )
      .map(quote)
      .join(" ") +
    ' "$@"\n'
  );
}

export function allowedRoleTool(role: StageRole, name: string): boolean {
  return (
    name === "t3_submit_output" ||
    (role === "reviewer" && REVIEW_BROWSER_TOOLS.some((tool) => tool === name))
  );
}
