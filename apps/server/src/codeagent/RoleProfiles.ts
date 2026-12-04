import { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { Role, StageError } from "./StageDispatch.ts";
import { roleLauncher, seatbeltPolicy } from "./roleIsolation.ts";

const Id = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/));
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const ApprovedProfile = Schema.Struct({
  id: Id,
  role: Role,
  instanceId: Id,
  model: Schema.NonEmptyString,
  executable: Schema.NonEmptyString,
  useHostCodex: Schema.optionalKey(Schema.Boolean),
  modelProxyPort: Schema.optionalKey(Port),
  testUrl: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d+\/[^?#]*$/)),
  ),
});
type ApprovedProfile = typeof ApprovedProfile.Type;
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ApprovedProfile)));
const codexConfig = Schema.decodeUnknownOption(
  Schema.Struct({
    binaryPath: Schema.String,
    homePath: Schema.String,
    launchArgs: Schema.optionalKey(Schema.String),
    shadowHomePath: Schema.optionalKey(Schema.String),
  }),
);
const denied = (message: string) => new StageError({ message });
const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const userHome = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const codexHome = path.resolve(environment.CODEX_HOME || path.join(userHome, ".codex"));
  const digest = yield* Digest.Digest;
  const base = path.join(config.stateDir, "codeagent");
  const file = path.join(base, "roles.json");
  const list = Effect.fn("CodeAgentRoles.list")(
    function* () {
      if (!(yield* fs.exists(file))) return [];
      const profiles = yield* fs.readFileString(file).pipe(Effect.flatMap(decode));
      if (
        new Set(profiles.map((p) => p.id)).size !== profiles.length ||
        new Set(profiles.map((p) => p.instanceId)).size !== profiles.length
      )
        return yield* denied(
          "Each approved role profile needs a distinct ID and provider instance.",
        );
      return profiles;
    },
    Effect.mapError(() => denied("The host could not read its approved role profiles.")),
  );
  const prepare = Effect.fn("CodeAgentRoles.prepare")(
    function* (profile: ApprovedProfile) {
      if (platform !== "darwin" || !(yield* fs.exists("/usr/bin/sandbox-exec")))
        return yield* denied("This host lacks the macOS execution sandbox.");
      const root = path.join(base, "roles", profile.id);
      const workspace = path.join(root, "workspace"),
        home = path.join(root, "home"),
        temporary = path.join(root, "tmp");
      const launcher = path.join(root, "provider"),
        policyFile = path.join(root, "role.sb");
      const instance = (yield* settings.getSettings).providerInstances[
        ProviderInstanceId.make(profile.instanceId)
      ];
      const conf = codexConfig(instance?.config);
      if (
        !instance ||
        instance.driver !== "codex" ||
        instance.enabled === false ||
        conf._tag === "None" ||
        conf.value.binaryPath !== launcher ||
        conf.value.homePath !== (profile.useHostCodex ? codexHome : home) ||
        conf.value.launchArgs?.trim() ||
        conf.value.shadowHomePath?.trim() ||
        instance.environment?.length
      )
        return yield* denied(
          "The registered Codex instance must use the approved launcher and account location.",
        );
      if (
        !path.isAbsolute(profile.executable) ||
        (yield* fs.stat(profile.executable)).type !== "File"
      )
        return yield* denied("The approved native provider executable is unavailable.");
      const realState = yield* fs.realPath(config.stateDir);
      if ((yield* fs.realPath(base)) !== path.join(realState, "codeagent"))
        return yield* denied("The role directory contains an external link.");
      for (const dir of [
        path.dirname(root),
        root,
        workspace,
        temporary,
        ...(profile.useHostCodex ? [] : [home]),
      ]) {
        yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
        if ((yield* fs.realPath(dir)) !== path.join(realState, path.relative(config.stateDir, dir)))
          return yield* denied("The role directory contains an external link.");
      }
      const resolved = {
        role: profile.role,
        workspace: yield* fs.realPath(workspace),
        home,
        hostAccount: profile.useHostCodex
          ? { home: userHome, codexHome: yield* fs.realPath(codexHome) }
          : undefined,
        temporary: yield* fs.realPath(temporary),
        executable: yield* fs.realPath(profile.executable),
        modelProxyPort: profile.modelProxyPort,
        hostPort: config.port,
      };
      const policy = profile.useHostCodex ? "" : seatbeltPolicy(resolved);
      const script = roleLauncher(resolved, policyFile);
      const write = Effect.fnUntraced(function* (filePath: string, body: string, mode: number) {
        if ((yield* fs.exists(filePath)) && (yield* fs.readFileString(filePath)) === body) return;
        const dir = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: "install-" });
        const staging = path.join(dir, "replacement");
        yield* fs.writeFileString(staging, body, { mode });
        yield* fs.rename(staging, filePath);
      }, Effect.scoped);
      if (!profile.useHostCodex) yield* write(policyFile, policy, 0o600);
      yield* write(launcher, script, 0o700);
      const policyId = yield* digest
        .digest(
          Digest.sha256,
          new TextEncoder().encode(
            [
              profile.id,
              profile.instanceId,
              profile.model,
              profile.testUrl ?? "",
              policy,
              script,
            ].join("\n"),
          ),
        )
        .pipe(Effect.map(Hex.encode));
      return {
        id: profile.id,
        role: profile.role,
        project: resolved.workspace,
        instanceId: profile.instanceId,
        model: profile.model,
        policyId,
      };
    },
    Effect.mapError((error) =>
      error._tag === "CodeAgentStageError"
        ? error
        : denied("The isolated execution profile is not ready."),
    ),
  );
  const resolve = Effect.fn("CodeAgentRoles.resolve")(function* (id: string, role: Role) {
    const profile = (yield* list()).find((item) => item.id === id && item.role === role);
    if (!profile) return yield* denied("This role has no matching approved profile on the host.");
    return yield* prepare(profile);
  });
  return { list, resolve };
});
export class RoleProfiles extends Context.Service<RoleProfiles, Effect.Success<typeof make>>()(
  "t3/codeagent/RoleProfiles",
) {}
export const layer = Layer.effect(RoleProfiles, make);
