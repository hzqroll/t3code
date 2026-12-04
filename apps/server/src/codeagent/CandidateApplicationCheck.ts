import {
  CodeAgentRunningVersion,
  type CodeAgentApplicationCriterion,
  type CodeAgentCandidate,
  type CodeAgentValidationReceipt,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Net from "@t3tools/shared/Net";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";
import { readCandidateArchive } from "./CandidateArchive.ts";
import { emptyCheck } from "./CandidateBrowserCheck.ts";
import { isolatedNode, probeApplication } from "./CandidateProcess.ts";
import { DevelopmentGit } from "./DevelopmentGit.ts";
import { COMMIT_HEADER, TREE_HEADER, VERSION_PATH } from "./StaticCandidateSite.ts";

const hashSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const scriptSpec = Schema.Struct({
  file: Schema.String.check(Schema.isPattern(/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.mjs$/u)),
  sha256: hashSchema,
});
const profileSchema = Schema.Struct({
  repositoryId: Schema.String,
  repositoryVersion: Schema.Int,
  build: scriptSpec,
  test: scriptSpec,
  probe: Schema.Struct({
    path: Schema.String.check(Schema.isPattern(/^\/[A-Za-z0-9][A-Za-z0-9/_-]*$/u)),
    status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
    bodySha256: hashSchema,
  }),
});
const liveIdentity = Schema.Struct({
  ...CodeAgentRunningVersion.fields,
  artifact: hashSchema,
  instance: Schema.String,
});
const decodeProfile = Schema.decodeUnknownEffect(Schema.fromJsonString(profileSchema));
const decodeVersion = Schema.decodeUnknownEffect(Schema.fromJsonString(liveIdentity));
const diagnostic = (reason: Exclude<CodeAgentValidationReceipt["reason"], null>) => ({
  ...emptyCheck,
  reason,
});

export const makeApplicationCheck = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const git = yield* DevelopmentGit;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* HostProcess.Platform;
  const executable = yield* HostProcess.ExecutablePath;
  const net = yield* Net.NetService.pipe(Effect.provide(Net.layer));
  const hash = (bytes: Uint8Array) =>
    digest.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode));

  return Effect.fn("CodeAgentCandidateApplication.run")(function* (
    attempt: string,
    candidate: CodeAgentCandidate,
    criterion: CodeAgentApplicationCriterion,
  ) {
    if (platform !== "darwin") return diagnostic("runtime-unavailable");
    const profilePath = path.join(
      config.stateDir,
      "codeagent",
      "validation-profiles",
      criterion.profileSha256 + ".json",
    );
    const raw = yield* fs.readFile(profilePath).pipe(Effect.orElseSucceed(() => null));
    if (!raw || raw.byteLength > 16384 || (yield* hash(raw)) !== criterion.profileSha256)
      return diagnostic("unapproved-profile");
    const profile = yield* decodeProfile(new TextDecoder().decode(raw)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (
      !profile ||
      profile.repositoryId !== candidate.repositoryId ||
      profile.repositoryVersion !== candidate.repositoryVersion
    )
      return diagnostic("unapproved-profile");
    const archive = yield* readCandidateArchive(attempt, candidate.sha, () => true).pipe(
      Effect.provideService(DevelopmentGit, git),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const buildScript = archive.files.get(profile.build.file);
    const testScript = archive.files.get(profile.test.file);
    if (
      !buildScript ||
      !testScript ||
      (yield* hash(buildScript)) !== profile.build.sha256 ||
      (yield* hash(testScript)) !== profile.test.sha256
    )
      return diagnostic("unapproved-profile");

    const scratch = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "codeagent-application-" }),
    );
    const source = path.join(scratch, "source");
    const service = path.join(scratch, "service");
    const test = path.join(scratch, "test");
    for (const dir of [source, service, test]) yield* fs.makeDirectory(dir);
    for (const [relative, body] of archive.files) {
      const file = path.join(source, relative);
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFile(file, body, { flag: "wx" });
    }
    const binary = yield* fs.realPath(executable);
    const version = archive.version;
    const env = { CODEAGENT_COMMIT: version.sha, CODEAGENT_TREE: version.tree };
    let buildExit: number | null = null;
    let testExit: number | null = null;
    let artifactSha256: string | null = null;
    let responseStatus: number | null = null;
    let responseSha256: string | null = null;
    let output = "";
    let observedStart: CodeAgentRunningVersion | null = null;
    let observedEnd: CodeAgentRunningVersion | null = null;
    const report = Effect.fnUntraced(function* (reason: CodeAgentValidationReceipt["reason"]) {
      return {
        ...emptyCheck,
        reason,
        observedStart,
        observedEnd,
        script: {
          profileSha256: criterion.profileSha256,
          buildScriptSha256: profile.build.sha256,
          testScriptSha256: profile.test.sha256,
          artifactSha256,
          buildExit,
          testExit,
          responseStatus,
          responseSha256,
          output,
          outputSha256: yield* hash(new TextEncoder().encode(output)),
        },
      };
    });

    const build = yield* isolatedNode(
      binary,
      source,
      path.join(source, profile.build.file),
      { role: "build" },
      env,
    );
    buildExit = yield* Effect.promise(() => build.done).pipe(
      Effect.timeout("60 seconds"),
      Effect.orElseSucceed(() => null),
    );
    output = build.summary().slice(0, 16000);
    if (buildExit !== 0 || !build.stdout().length) return yield* report("build-failed");
    const artifact = build.stdout();
    artifactSha256 = yield* hash(artifact);
    const entry = path.join(service, "app.mjs");
    yield* fs.writeFile(entry, artifact, { flag: "wx" });
    const port = yield* net.findAvailablePort(0, "127.0.0.1");
    const instance = Hex.encode(yield* random.randomBytes(16));
    const origin = "http://127.0.0.1:" + port;
    const app = yield* isolatedNode(
      binary,
      service,
      entry,
      { role: "serve", port },
      {
        ...env,
        HOST: "127.0.0.1",
        PORT: String(port),
        CODEAGENT_INSTANCE: instance,
        CODEAGENT_ARTIFACT: artifactSha256,
      },
    );
    const readVersion = probeApplication(port, VERSION_PATH).pipe(
      Effect.flatMap((response) =>
        decodeVersion(response.status === 200 ? response.body.toString("utf8") : ""),
      ),
    );
    const start = yield* readVersion.pipe(
      Effect.retry({ times: 50, schedule: Schedule.spaced("100 millis") }),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    );
    const matches = (observed: typeof start) =>
      observed?.sha === version.sha &&
      observed.tree === version.tree &&
      observed.artifact === artifactSha256 &&
      observed.instance === instance;
    if (start) observedStart = { sha: start.sha, tree: start.tree };
    if (!matches(start)) {
      output = app.summary().slice(0, 16000);
      return yield* report(start ? "wrong-runtime-version" : "runtime-unavailable");
    }
    const actual = yield* probeApplication(port, profile.probe.path).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!actual) return yield* report("runtime-unavailable");
    responseStatus = actual.status;
    responseSha256 = yield* hash(actual.body);
    if (
      actual.headers[COMMIT_HEADER] !== version.sha ||
      actual.headers[TREE_HEADER] !== version.tree ||
      actual.headers["x-codeagent-instance"] !== instance
    )
      return yield* report("wrong-runtime-version");
    if (responseStatus !== profile.probe.status || responseSha256 !== profile.probe.bodySha256)
      return yield* report("api-assertion-failed");
    const testPath = path.join(test, "case.mjs");
    yield* fs.writeFile(testPath, testScript, { flag: "wx" });
    const check = yield* isolatedNode(
      binary,
      test,
      testPath,
      { role: "test", port },
      { CODEAGENT_URL: origin },
    );
    testExit = yield* Effect.promise(() => check.done).pipe(
      Effect.timeout("60 seconds"),
      Effect.orElseSucceed(() => null),
    );
    output = [check.stdout().toString("utf8"), check.summary()]
      .filter(Boolean)
      .join("\n")
      .slice(0, 16000);
    const end = yield* readVersion.pipe(Effect.orElseSucceed(() => null));
    if (end) observedEnd = { sha: end.sha, tree: end.tree };
    return yield* report(
      !end
        ? "runtime-unavailable"
        : !matches(end)
          ? "wrong-runtime-version"
          : testExit !== 0
            ? "script-failed"
            : null,
    );
  }, Effect.scoped);
});
