import type { CodeAgentRunningVersion } from "@t3tools/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The scoped static fixture binds a private loopback port and never proxies.
import * as NodeHttp from "node:http";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readCandidateArchive } from "./CandidateArchive.ts";
import { DevelopmentGit } from "./DevelopmentGit.ts";
import { StageError } from "./StageDispatch.ts";

export const VERSION_PATH = "/.well-known/codeagent-build";
export const COMMIT_HEADER = "x-codeagent-commit";
export const TREE_HEADER = "x-codeagent-tree";
const MIME_TYPES: ReadonlyMap<string, string> = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".json", "application/json"],
  [".txt", "text/plain; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".woff2", "font/woff2"],
]);

interface SiteFile {
  readonly mime: string;
  readonly bytes: Buffer;
}
const fail = (message: string) => new StageError({ message });

function listen(version: CodeAgentRunningVersion, files: ReadonlyMap<string, SiteFile>) {
  const server = NodeHttp.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    let key: string;
    try {
      key = decodeURIComponent((req.url ?? "").split("?")[0] ?? "");
    } catch {
      res.writeHead(400).end();
      return;
    }
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader(COMMIT_HEADER, version.sha);
    res.setHeader(TREE_HEADER, version.tree);
    res.setHeader(
      "content-security-policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'",
    );
    if (key === VERSION_PATH) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(version));
      return;
    }
    const file = files.get(key);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("content-type", file.mime);
    res.end(req.method === "HEAD" ? undefined : file.bytes);
  });
  return Effect.acquireRelease(
    Effect.callback<{ server: NodeHttp.Server; origin: string }, StageError>((resume) => {
      server.once("error", () =>
        resume(Effect.fail(fail("The candidate service could not listen."))),
      );
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          resume(Effect.fail(fail("The candidate service did not obtain a local address.")));
          return;
        }
        resume(Effect.succeed({ server, origin: "http://127.0.0.1:" + address.port }));
      });
    }),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
      }),
  ).pipe(Effect.map(({ origin }) => origin));
}

const make = Effect.gen(function* () {
  const git = yield* DevelopmentGit;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const load = Effect.fn("CodeAgentStaticCandidateSite.load")(function* (id: string, sha: string) {
    const mime = (name: string) => MIME_TYPES.get(path.extname(name).toLowerCase());
    const archive = yield* readCandidateArchive(id, sha, (name) => mime(name) !== undefined).pipe(
      Effect.provideService(DevelopmentGit, git),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const files = new Map<string, SiteFile>();
    for (const [name, bytes] of archive.files) files.set("/" + name, { mime: mime(name)!, bytes });
    return { version: archive.version, files };
  });
  const start = Effect.fn("CodeAgentStaticCandidateSite.start")(
    function* (id: string, sha: string) {
      const { version, files } = yield* load(id, sha);
      return yield* listen(version, files);
    },
    Effect.mapError((error) =>
      error._tag === "CodeAgentStageError"
        ? error
        : fail("The candidate service could not be started."),
    ),
  );
  return { start };
});

export class StaticCandidateSite extends Context.Service<
  StaticCandidateSite,
  Effect.Success<typeof make>
>()("t3/codeagent/StaticCandidateSite") {}
export const layer = Layer.effect(StaticCandidateSite, make);
