import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { openZipArchive } from "../zipArchive.ts";
import { DevelopmentGit } from "./DevelopmentGit.ts";
import { StageError } from "./StageDispatch.ts";

const maxBytes = 24 * 1024 * 1024;
const invalid = (message: string) => new StageError({ message });

export const readCandidateArchive = Effect.fn("CodeAgentCandidateArchive.read")(function* (
  id: string,
  sha: string,
  include: (relative: string) => boolean,
) {
  const git = yield* DevelopmentGit;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "codeagent-archive-" });
  const archivePath = path.join(scratch, "candidate.zip");
  const version = yield* git.archiveBuild(id, sha, archivePath);
  if (Number((yield* fs.stat(archivePath)).size) > maxBytes)
    return yield* invalid("The candidate archive exceeds the size limit.");
  const archive = yield* openZipArchive(archivePath, invalid);
  if (archive.entryCount > 16000) return yield* invalid("Too many candidate files.");
  const files = new Map<string, Buffer>();
  let bytes = 0;
  for (;;) {
    const entry = yield* archive.next;
    if (!entry) break;
    const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
    const name = entry.fileName;
    if (name.endsWith("/") || (unixType !== 0 && unixType !== 0o100000) || !include(name)) continue;
    if (
      name.startsWith("/") ||
      name.includes("\\") ||
      name.split("/").some((part) => !part || part === "." || part === "..")
    )
      return yield* invalid("Unexpected candidate archive path.");
    bytes += entry.uncompressedSize;
    if (bytes > maxBytes) return yield* invalid("The candidate contents exceed the size limit.");
    const chunks = yield* Effect.scoped(
      Effect.gen(function* () {
        const readable = yield* archive.streamEntry(entry);
        return yield* NodeStream.fromReadable<Uint8Array, StageError>({
          evaluate: () => readable,
          onError: () => invalid("The candidate build could not be read."),
        }).pipe(Stream.runCollect);
      }),
    );
    files.set(name, Buffer.concat(chunks));
  }
  return { version, files };
}, Effect.scoped);
