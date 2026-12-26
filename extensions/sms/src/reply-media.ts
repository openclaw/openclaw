import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-local-roots";
import { resolveOutboundMediaAccessForConfig } from "openclaw/plugin-sdk/outbound-media";
import { getSessionEntryAsync } from "openclaw/plugin-sdk/session-store-runtime";
import { withTimeout } from "openclaw/plugin-sdk/time-runtime";
import { prepareSmsMediaAttempt, sendPreparedSmsMediaAttempt, sendSmsTextChunks } from "./send.js";
import type { ResolvedSmsAccount } from "./types.js";

export async function sendSmsReply(
  target: { account: ResolvedSmsAccount; to: string },
  reply: { text?: string; mediaUrls: readonly string[] },
  context: { cfg: OpenClawConfig; agentId: string; sessionKey: string },
  warn: (message: string) => void,
) {
  const readSession = () =>
    getSessionEntryAsync(context).then((e) => `${e?.sessionId} ${e?.lifecycleRevision}`);
  const session = reply.mediaUrls.length > 0 ? readSession() : undefined;
  session?.catch(() => undefined);
  let visibleReplySent = Boolean(reply.text);
  if (reply.text) {
    await sendSmsTextChunks({ ...target, text: reply.text });
  }
  const failures: unknown[] = [];
  for (const mediaUrl of reply.mediaUrls) {
    let cleanup: (() => Promise<void>) | undefined;
    try {
      const media = {
        mediaUrl,
        mediaAccess: resolveOutboundMediaAccessForConfig(context.cfg),
        mediaLocalRoots: getAgentScopedMediaLocalRoots(context.cfg, context.agentId),
      };
      const preparation = prepareSmsMediaAttempt({ ...target, ...media, text: "" });
      const attempt = await withTimeout(preparation, 60_000);
      cleanup = attempt.cleanupHostedMedia;
      if ((await readSession()) !== (await session)) {
        await cleanup();
        warn("SMS reply attachment held back: the session changed");
        return { visibleReplySent };
      }
      await sendPreparedSmsMediaAttempt({ ...target, attempt });
      visibleReplySent = true;
    } catch (error) {
      failures.push(error);
      if (error instanceof PlatformMessageNotDispatchedError) {
        await cleanup?.().catch(() => undefined);
      }
      warn(`SMS reply attachment failed: ${error instanceof Error ? error.name : "unknown"}`);
    }
  }
  if (failures.length > 0) {
    const note = "⚠️ An attachment may not have arrived.";
    const noted = await sendSmsTextChunks({ ...target, text: note }).catch(() => undefined);
    if (!noted && !visibleReplySent) {
      throw failures[0];
    }
  }
  return { visibleReplySent: visibleReplySent || failures.length > 0 };
}
