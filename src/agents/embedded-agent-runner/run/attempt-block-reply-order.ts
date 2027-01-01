import { isPassThroughRemoteMediaSource } from "@openclaw/media-core/media-source-url";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import type { SandboxContext } from "../../sandbox/types.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type BlockReplyCallbacks = Pick<EmbeddedRunAttemptParams, "onBlockReply" | "onBlockReplyFlush">;
type BlockReplyInput = BlockReplyCallbacks & Pick<EmbeddedRunAttemptParams, "config">;

type ReplySandbox = Pick<SandboxContext, "containerWorkdir" | "workspaceDir" | "workspaceSync">;

/**
 * Holds a reply with a file until the project folder has it, and keeps later replies behind it.
 * If the copy fails, the reply takes its files from the sandbox.
 */
export function orderBlockReplies(
  attempt: BlockReplyInput,
  sandbox: ReplySandbox | null | undefined,
): BlockReplyCallbacks {
  const { config, onBlockReply, onBlockReplyFlush } = attempt;
  if (!onBlockReply || !sandbox?.workspaceSync) {
    return { onBlockReply, onBlockReplyFlush };
  }
  const { workspaceSync } = sandbox;
  let held: Promise<void> | undefined;
  return {
    onBlockReply: (payload, context) => {
      const files = resolveSendableOutboundReplyParts(payload).mediaUrls.filter(
        (source) => !isPassThroughRemoteMediaSource(source),
      );
      if (files.length === 0 && !held) {
        return onBlockReply(payload, context);
      }
      const previous = held;
      const started = Promise.withResolvers<void>();
      held = started.promise;
      return (async () => {
        await previous;
        let delivery: ReturnType<typeof onBlockReply>;
        try {
          const reply =
            files.length === 0
              ? payload
              : await workspaceSync.settle().then(
                  () => payload,
                  async () => {
                    const { applyPreparedReplyMedia, createReplyMediaSourcePreparer } =
                      await import("../../../auto-reply/reply/reply-media-paths.js");
                    const prepareFromSandbox = createReplyMediaSourcePreparer({
                      cfg: config ?? {},
                      workspaceDir: sandbox.workspaceDir,
                      sandboxRoot: sandbox.workspaceDir,
                      sandboxContainerWorkdir: sandbox.containerWorkdir,
                    });
                    return applyPreparedReplyMedia(payload, await prepareFromSandbox(files));
                  },
                );
          delivery = onBlockReply(reply, context);
        } finally {
          started.resolve();
          if (held === started.promise) {
            held = undefined;
          }
        }
        await delivery;
      })();
    },
    onBlockReplyFlush:
      onBlockReplyFlush &&
      (async (context) => {
        await held;
        await onBlockReplyFlush(context);
      }),
  };
}
