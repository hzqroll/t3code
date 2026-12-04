// @effect-diagnostics-next-line nodeBuiltinImport:off -- Seatbelt must wrap the actual executable and its complete lifetime.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local probes never follow redirects or consult proxy settings.
import * as NodeHttp from "node:http";
import * as Effect from "effect/Effect";
import { StageError } from "./StageDispatch.ts";

type Access = { role: "build" } | { role: "serve" | "test"; port: number };

export function isolatedNode(
  executable: string,
  directory: string,
  script: string,
  access: Access,
  env: Record<string, string>,
) {
  const policy = [
    "(version 1)",
    "(deny default)",
    '(import "dyld-support.sb")',
    '(allow file-map-executable (subpath "/System/Library") (subpath "/usr/lib") (literal ' +
      JSON.stringify(executable) +
      "))",
    "(allow sysctl-read)",
    "(allow file-read-metadata)",
    '(allow file-read* (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/private/etc/localtime"))',
    "(allow file-read* (literal " +
      JSON.stringify(executable) +
      ") (subpath " +
      JSON.stringify(directory) +
      "))",
    "(allow process-exec (literal " + JSON.stringify(executable) + "))",
    ...(access.role === "serve"
      ? ['(allow network-bind network-inbound (local tcp "localhost:' + access.port + '"))']
      : []),
    ...(access.role === "test"
      ? ['(allow network-outbound (remote tcp "localhost:' + access.port + '"))']
      : []),
  ].join("\n");
  return Effect.acquireRelease(
    Effect.try({
      try: () => {
        const child = NodeChildProcess.spawn(
          "/usr/bin/sandbox-exec",
          ["-p", policy, executable, "--max-old-space-size=256", script],
          {
            cwd: directory,
            env: { LANG: "C", ...env },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let size = 0;
        let error = "";
        const collect = (chunks: Buffer[], buffer: Buffer) => {
          size += buffer.length;
          if (size <= (access.role === "build" ? 8_000_000 : 32_000)) chunks.push(buffer);
          else {
            error = "Process output exceeded its limit.";
            child.kill("SIGKILL");
          }
        };
        child.stdout.on("data", (bytes: Buffer) => collect(stdout, bytes));
        child.stderr.on("data", (bytes: Buffer) => collect(stderr, bytes));
        const done = new Promise<number | null>((resolve) => {
          child.once("error", () => {
            error = "The isolated process could not start.";
          });
          child.once("close", (code, signal) => {
            if (signal && !error) error = "Process terminated by " + signal;
            resolve(error ? null : code);
          });
        });
        return {
          stop: () => child.kill("SIGKILL"),
          done,
          stdout: () => Buffer.concat(stdout),
          summary: () => [Buffer.concat(stderr).toString("utf8"), error].filter(Boolean).join("\n"),
        };
      },
      catch: () => new StageError({ message: "The isolated candidate process could not start." }),
    }),
    (child) =>
      Effect.promise(async () => {
        child.stop();
        await child.done;
      }),
  );
}

export const probeApplication = (port: number, path: string) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<{
        status: number;
        body: Buffer;
        headers: NodeHttp.IncomingHttpHeaders;
      }>((resolve, reject) => {
        const req = NodeHttp.get({ host: "127.0.0.1", port, path, agent: false, signal }, (res) => {
          let size = 0;
          const chunks: Buffer[] = [];
          res.on("data", (part: Buffer) => {
            size += part.length;
            if (size > 1_000_000) res.destroy(new Error("Response too large."));
            else chunks.push(part);
          });
          res.once("error", reject);
          res.once("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          );
        });
        req.setTimeout(2000, () => req.destroy(new Error("Request timed out.")));
        req.once("error", reject);
      }),
    catch: () => new StageError({ message: "The candidate service did not respond." }),
  }).pipe(Effect.timeout("3 seconds"));
