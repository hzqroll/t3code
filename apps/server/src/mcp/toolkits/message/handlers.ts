import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { chatMessageHash } from "../../../codeagent/KnowledgeChat.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { unavailable } from "../../threadAccess.ts";
import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { MessageToolkit } from "./tools.ts";

const handlers = {
  t3_capture_knowledge: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        "Select project knowledge",
      );
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const shell = yield* threads
        .getThreadShell(thread.threadId)
        .pipe(Effect.mapError(unavailable));
      if (!shell || shell.deletedAt !== null) return yield* unavailable();
      const messages = input.messageId
        ? [
            ...(yield* threads
              .getMessagesById(thread.threadId, [input.messageId])
              .pipe(Effect.mapError(unavailable))).values(),
          ]
        : (yield* threads
            .getThreadSnapshotWindow(thread.threadId, {
              rowLimit: 40,
              userTurnLimit: 10,
              deferWork: true,
            })
            .pipe(Effect.mapError(unavailable))).projection.messages;
      const matches = messages
        .filter(
          (m) =>
            m.threadId === thread.threadId &&
            !m.streaming &&
            !m.workflowScript &&
            m.role !== "system",
        )
        .flatMap((m) => {
          const idx = input.start ?? m.text.indexOf(input.excerpt);
          if (idx < 0 || m.text.slice(idx, idx + input.excerpt.length) !== input.excerpt) return [];
          return [
            {
              m,
              idx,
              repeated: input.start === undefined && m.text.indexOf(input.excerpt, idx + 1) !== -1,
            },
          ];
        });
      const selected = matches[0];
      if (!selected || matches.length !== 1 || selected.repeated)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Select a unique exact excerpt in this thread. If it repeats, specify the message ID and character offset.",
        });
      return {
        knowledgeExcerpt: {
          messageId: selected.m.id,
          start: selected.idx,
          end: selected.idx + input.excerpt.length,
          sourceHash: chatMessageHash(DateTime.formatIso(selected.m.updatedAt), selected.m.text),
        },
        message:
          "The excerpt is ready in this thread. The user can select a project and confirm sharing.",
      };
    }),
  ),
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.succeed({
      sentMessage: input.message,
      message: "Shown to the user. Don't repeat it.",
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
