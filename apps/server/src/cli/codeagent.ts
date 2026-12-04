import * as DateTime from "effect/DateTime";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { baseDirFlag } from "./config.ts";
import { discoverPairTarget } from "./pair.ts";

const pairOwner = Command.make("pair-owner", { baseDir: baseDirFlag }).pipe(
  Command.withDescription(
    "Pair the first codeAgent owner with a running host using this local terminal.",
  ),
  Command.withHandler(({ baseDir }) =>
    Effect.gen(function* () {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        return yield* new CliError.UserError({
          cause: "Open an interactive terminal on the execution host to pair the first owner.",
        });
      }
      const target = yield* discoverPairTarget(Option.getOrUndefined(baseDir));
      if (!target.descriptor.capabilities.codeAgentReview) {
        return yield* new CliError.UserError({
          cause: "This host does not support codeAgent owner reviews.",
        });
      }
      const path = yield* Path.Path;
      const store = yield* Effect.promise(() => import("../codeagent/Database.ts"));
      const review = yield* Effect.promise(() => import("../codeagent/Review.ts"));
      const ticket = yield* Effect.flatMap(review.Review, (service) => service.bootstrap()).pipe(
        Effect.provide(
          review.layer.pipe(
            Layer.provide(store.layerAt(path.join(target.baseDir, target.variant))),
          ),
        ),
      );
      yield* Console.log(
        "Enter this one-time owner code in the codeAgent workbench before " +
          DateTime.formatIso(DateTime.makeUnsafe(ticket.expiresAt)) +
          ":\n" +
          ticket.code,
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  ),
);

export const codeAgentCommand = Command.make("codeagent").pipe(
  Command.withSubcommands([pairOwner]),
);
