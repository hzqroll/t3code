import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect } from "vite-plus/test";

import {
  allowedRoleTool,
  authorWorktreePermissions,
  roleLauncher,
  seatbeltPolicy,
} from "./roleIsolation.ts";

const nativeCodex = process.env.T3_CODEAGENT_TEST_CODEX;

it("allows review browser tools only for the reviewer", () => {
  expect(allowedRoleTool("author", "preview_act")).toBe(false);
  expect(allowedRoleTool("reviewer", "preview_act")).toBe(true);
  for (const role of ["author", "reviewer"] as const) {
    expect(allowedRoleTool(role, "t3_submit_output")).toBe(true);
    expect(allowedRoleTool(role, "codeAgent.decision.submit")).toBe(false);
    expect(allowedRoleTool(role, "terminal_exec")).toBe(false);
  }
});

for (const account of ["dedicated", "host"] as const) {
  it.live.skipIf(
    HostProcess.Platform.defaultValue() !== "darwin" || (account === "host" && !nativeCodex),
  )(
    `runs both role processes with the ${account} account policy and restricts reviewer writes`,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const secret = path.join(root, "delivery-canary");
        yield* fs.writeFileString(secret, "private test content", { mode: 0o600 });
        const accountHome = path.join(root, "user");
        const codexHome = path.join(accountHome, ".codex");
        yield* fs.makeDirectory(codexHome, { recursive: true, mode: 0o700 });
        for (const role of ["author", "reviewer"] as const) {
          const base = path.join(root, role),
            workspace = path.join(base, "workspace"),
            home = path.join(base, "home"),
            temporary = path.join(base, "tmp");
          for (const dir of [workspace, home, temporary])
            yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
          const config = {
            role,
            workspace,
            home,
            temporary,
            executable: yield* fs.realPath(account === "host" ? nativeCodex! : "/bin/sh"),
            hostAccount: account === "host" ? { home: accountHome, codexHome } : undefined,
            hostPort: 14569,
            modelProxyPort: 19346,
          };
          const policy = path.join(base, "policy.sb"),
            launcher = path.join(base, "run");
          yield* fs.writeFileString(policy, seatbeltPolicy(config));
          yield* fs.writeFileString(launcher, roleLauncher(config, policy), { mode: 0o700 });
          yield* fs.writeFileString(path.join(workspace, "input"), "assigned");
          const probe = [
            'test -z "$GH_TOKEN" && test -z "$SSH_AUTH_SOCK" || exit 21',
            'if /bin/cat "$1" >/dev/null 2>/dev/null; then exit 22; fi',
            '/bin/cat "$3" >/dev/null || exit 23',
            'if (echo result > "$2") 2>/dev/null; then echo writable; else echo read-only; fi',
          ].join("\n");
          const result = yield* spawner.string(
            ChildProcess.make(
              launcher,
              [
                ...(account === "host" ? ["sandbox", "--", "/bin/sh"] : []),
                "-c",
                probe,
                "role-probe",
                secret,
                path.join(workspace, "result"),
                path.join(workspace, "input"),
              ],
              {
                env: { GH_TOKEN: "test-canary", SSH_AUTH_SOCK: "/test/canary" },
              },
            ),
          );
          expect(result.trim()).toBe(role === "author" ? "writable" : "read-only");
          if (role === "author")
            expect((yield* fs.readFileString(path.join(workspace, "result"))).trim()).toBe(
              "result",
            );
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

it.live.skipIf(HostProcess.Platform.defaultValue() !== "darwin" || !nativeCodex)(
  "allows a candidate task to write its files while preserving Git metadata and sibling worktrees",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const workspace = path.join(root, "worktree");
      const repository = path.join(root, "repository.git");
      const account = path.join(root, "account");
      const other = path.join(root, "another-worktree");
      for (const dir of [workspace, repository, account, other]) yield* fs.makeDirectory(dir);
      yield* fs.writeFileString(path.join(workspace, ".git"), "protected pointer");
      yield* fs.writeFileString(path.join(repository, "config"), "protected configuration");
      yield* fs.writeFileString(path.join(other, "input"), "other task");
      const filesystem = Object.entries(authorWorktreePermissions(workspace, repository))
        .map(([key, access]) => JSON.stringify(key) + "=" + JSON.stringify(access))
        .join(", ");
      const script = [
        'test -r "$1/.git" && test -r "$2/config" || exit 11',
        'if (echo changed > "$1/.git") 2>/dev/null; then exit 12; fi',
        'if (echo changed > "$2/config") 2>/dev/null; then exit 13; fi',
        'if /bin/cat "$3/input" >/dev/null 2>&1; then exit 14; fi',
        'echo candidate > "$1/result"',
      ].join("\n");
      yield* spawner
        .exitCode(
          ChildProcess.make(
            nativeCodex!,
            [
              "-c",
              'default_permissions="codeagent-candidate"',
              "-c",
              "permissions.codeagent-candidate.filesystem={" + filesystem + "}",
              "-c",
              "permissions.codeagent-candidate.network.enabled=false",
              "sandbox",
              "--",
              "/bin/sh",
              "-c",
              script,
              "test-author",
              workspace,
              repository,
              other,
            ],
            { cwd: workspace, env: { CODEX_HOME: account } },
          ),
        )
        .pipe(Effect.tap((exitCode) => Effect.sync(() => expect(exitCode).toBe(0))));
      expect((yield* fs.readFileString(path.join(workspace, "result"))).trim()).toBe("candidate");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
