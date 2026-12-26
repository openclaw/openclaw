import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  collectErrorGraphCandidates,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-local-roots";
import { resolveOutboundMediaAccessForConfig } from "openclaw/plugin-sdk/outbound-media";
import { getSessionEntryAsync } from "openclaw/plugin-sdk/session-store-runtime";
import { prepareSmsMediaAttempt, sendPreparedSmsMediaAttempt, sendSmsTextChunks } from "./send.js";
import type { ResolvedSmsAccount } from "./types.js";

const NOTE_BY_CODE = new Map<unknown, string>([
  ["too-large", "⚠️ A file was too big to text. Ask for a smaller one."],
  ["max_bytes", "⚠️ A file was too big to text. Ask for a smaller one."],
  ["unsupported-media-type", "⚠️ A file type can't be texted. Ask for another format."],
]);

function noteFor(failure: unknown) {
  const causes = collectErrorGraphCandidates(failure, ({ cause }) => [cause]);
  const known = causes.map((cause) => NOTE_BY_CODE.get(Object(cause).code)).find(Boolean);
  return known ?? "⚠️ An attachment may not have arrived.";
}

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
      const signal = AbortSignal.timeout(60_000);
      const attempt = await prepareSmsMediaAttempt({ ...target, ...media, text: "", signal });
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
    const note = [...new Set(failures.map(noteFor))].join("\n");
    const noted = await sendSmsTextChunks({ ...target, text: note }).then(
      () => true,
      isChannelPartialDeliveryError,
    );
    if (!noted && !visibleReplySent) {
      throw failures[0];
    }
  }
  return { visibleReplySent: visibleReplySent || failures.length > 0 };
}
