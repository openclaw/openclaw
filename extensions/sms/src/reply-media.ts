import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  collectErrorGraphCandidates,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-local-roots";
import { resolveOutboundMediaAccessForConfig } from "openclaw/plugin-sdk/outbound-media";
import { getSessionEntryAsync } from "openclaw/plugin-sdk/session-store-runtime";
import {
  prepareSmsMediaAttempt,
  sendPreparedSmsMediaAttempt,
  sendSmsTextChunks,
  toSmsPlainText,
} from "./send.js";
import type { ResolvedSmsAccount } from "./types.js";

const DEADLINE = "sms.reply-attachment";

type Failure = readonly [note: string, reason: string];
const TOO_BIG: Failure = [
  "⚠️ A file was too big to text. Ask for a smaller one.",
  "the file is over the MMS size limit",
];
const NOT_SENT = "⚠️ A file couldn't be sent. Ask for the details as text.";
const FAILURE_BY_CODE = new Map<unknown, Failure>([
  ["too-large", TOO_BIG],
  ["max_bytes", TOO_BIG],
  [
    "unsupported-media-type",
    ["⚠️ A file type can't be texted. Ask for another format.", "Twilio MMS can't carry this type"],
  ],
  [
    "no-public-url",
    [
      NOT_SENT,
      "set publicWebhookUrl for this SMS account to a public HTTPS URL without a login, so Twilio can fetch attachments",
    ],
  ],
]);

function describeFailure(error: unknown, expired: boolean): Failure {
  const causes = collectErrorGraphCandidates(error, ({ cause }) => [cause]);
  const codes = causes.map((cause) => Object(cause).code);
  const known = codes.map((code) => FAILURE_BY_CODE.get(code)).find(Boolean);
  if (known) {
    return known;
  }
  const code = codes.find((value) => typeof value === "string");
  const name = code ?? (error instanceof Error ? error.name : "unknown");
  if (error instanceof PlatformMessageNotDispatchedError) {
    const reason = error.retryable ? name : "another run took over the session";
    return [NOT_SENT, expired ? `it took longer than timeouts["${DEADLINE}"] allows` : reason];
  }
  const status = Object(error).httpStatus;
  return status >= 400 && status < 500
    ? [NOT_SENT, `Twilio refused it (HTTP ${status})`]
    : ["⚠️ A file may not have arrived. If not, ask for it as text.", `outcome unknown (${name})`];
}

export async function sendSmsReply(
  target: {
    account: ResolvedSmsAccount;
    to: string;
    onPlatformSendDispatch?: () => Promise<void>;
  },
  reply: { text?: string; mediaUrls: readonly string[] },
  context: { cfg: OpenClawConfig; agentId: string; sessionKey: string },
  warn: (message: string) => void,
) {
  const readSession = () =>
    getSessionEntryAsync(context).then((e) => `${e?.sessionId} ${e?.lifecycleRevision}`);
  const session =
    reply.mediaUrls.length > 0 && !target.onPlatformSendDispatch ? readSession() : undefined;
  session?.catch(() => undefined);
  const text = toSmsPlainText(reply.text ?? "") && reply.text;
  let visibleReplySent = Boolean(text);
  if (text) {
    await sendSmsTextChunks({ ...target, text });
  }
  const failures: unknown[] = [];
  const notes = new Set<string>();
  for (const mediaUrl of reply.mediaUrls) {
    let cleanup: (() => Promise<void>) | undefined;
    const signal = AbortSignal.timeout(context.cfg.timeouts?.[DEADLINE] ?? 60_000);
    try {
      const media = {
        mediaUrl,
        mediaAccess: resolveOutboundMediaAccessForConfig(context.cfg),
        mediaLocalRoots: getAgentScopedMediaLocalRoots(context.cfg, context.agentId),
      };
      const attempt = await prepareSmsMediaAttempt({ ...target, ...media, text: "", signal });
      cleanup = attempt.cleanupHostedMedia;
      if (session && (await readSession()) !== (await session)) {
        await cleanup();
        warn("SMS reply attachment held back: the session changed");
        return { visibleReplySent };
      }
      await sendPreparedSmsMediaAttempt({
        ...target,
        attempt,
        onPlatformSendDispatch: async () => {
          await target.onPlatformSendDispatch?.();
          signal.throwIfAborted();
        },
      });
      visibleReplySent = true;
    } catch (error) {
      failures.push(error);
      if (error instanceof PlatformMessageNotDispatchedError) {
        await cleanup?.().catch(() => undefined);
      }
      const [note, reason] = describeFailure(error, signal.aborted);
      notes.add(note);
      warn(`SMS reply attachment failed: ${reason}`);
    }
  }
  if (failures.length > 0) {
    const noted = await sendSmsTextChunks({ ...target, text: [...notes].join("\n") }).then(
      () => true,
      isChannelPartialDeliveryError,
    );
    if (!noted && !visibleReplySent) {
      throw failures[0];
    }
  }
  return { visibleReplySent: visibleReplySent || failures.length > 0 };
}
