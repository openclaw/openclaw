import type { ChannelReplayClaimHandle } from "openclaw/plugin-sdk/persistent-dedupe";
import { feishuDedupeState } from "./dedup-state.js";

type FeishuDedupeLog = (...args: unknown[]) => void;

export type FeishuMessageProcessingClaim = ChannelReplayClaimHandle;

type FeishuMessageClaim = Awaited<ReturnType<typeof feishuDedupeState.guard.claim>>;

function dedupeOptions(namespace: string | undefined, log: FeishuDedupeLog | undefined) {
  return {
    ...(namespace ? { namespace } : {}),
    ...(log
      ? {
          onDiskError: (error: unknown) =>
            log(`feishu-dedup: persistent state error: ${String(error)}`),
        }
      : {}),
  };
}

export async function claimUnprocessedFeishuMessage(params: {
  messageId: string | undefined | null;
  namespace?: string;
  log?: FeishuDedupeLog;
}): Promise<FeishuMessageClaim> {
  return await feishuDedupeState.guard.claim(
    params.messageId,
    dedupeOptions(params.namespace, params.log),
  );
}

export async function finalizeFeishuMessageProcessing(params: {
  messageId: string | undefined | null;
  namespace?: string;
  log?: FeishuDedupeLog;
  processingClaim?: FeishuMessageProcessingClaim;
}): Promise<boolean> {
  const key = params.messageId?.trim();
  if (!key) {
    return false;
  }
  const options = dedupeOptions(params.namespace, params.log);
  const claim = params.processingClaim ?? (await feishuDedupeState.guard.claim(key, options));
  if ("kind" in claim && claim.kind !== "claimed") {
    return false;
  }
  return await ("kind" in claim ? claim.handle : claim).commit();
}

export async function hasProcessedFeishuMessage(
  messageId: string | undefined | null,
  namespace = "global",
  log?: FeishuDedupeLog,
): Promise<boolean> {
  return await feishuDedupeState.guard.hasRecent(messageId, dedupeOptions(namespace, log));
}

export async function warmupDedupFromPluginState(
  namespace: string,
  log?: FeishuDedupeLog,
): Promise<number> {
  return await feishuDedupeState.guard.warmup(namespace, (error) =>
    log?.(`feishu-dedup: warmup persistent state error: ${String(error)}`),
  );
}
