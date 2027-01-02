import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  collectErrorGraphCandidates,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-local-roots";
import { resolveOutboundMediaAccessForConfig } from "openclaw/plugin-sdk/outbound-media";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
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
    return [NOT_SENT, expired ? `it took longer than timeouts["${DEADLINE}"] allows` : name];
  }
  const status = Object(error).httpStatus;
  return status >= 400 && status < 500
    ? [NOT_SENT, `Twilio refused it (HTTP ${status})`]
    : ["⚠️ A file may not have arrived. If not, ask for it as text.", `outcome unknown (${name})`];
}

export async function sendSmsReply(
  target: { account: ResolvedSmsAccount; to: string },
  reply: { text?: string; mediaUrls: readonly string[] },
  context: { cfg: OpenClawConfig; agentId: string; turnSignal?: AbortSignal },
  warn: (message: string) => void,
) {
  const { cfg, agentId, turnSignal } = context;
  const text = toSmsPlainText(reply.text ?? "") && reply.text;
  let visibleReplySent = Boolean(text);
  if (text) {
    await sendSmsTextChunks({ ...target, text });
  }
  const failures: unknown[] = [];
  const notes = new Set<string>();
  for (const mediaUrl of reply.mediaUrls) {
    const deadline = AbortSignal.timeout(cfg.timeouts?.[DEADLINE] ?? 60_000);
    const signal = turnSignal ? AbortSignal.any([turnSignal, deadline]) : deadline;
    let preparing: ReturnType<typeof prepareSmsMediaAttempt> | undefined;
    try {
      preparing = prepareSmsMediaAttempt({
        ...target,
        mediaUrl,
        mediaAccess: resolveOutboundMediaAccessForConfig(cfg),
        mediaLocalRoots: getAgentScopedMediaLocalRoots(cfg, agentId),
        text: "",
        signal,
      });
      const attempt = await racePromiseWithAbortSignal(
        preparing,
        signal,
        ({ reason }) => new PlatformMessageNotDispatchedError("stopped waiting", { cause: reason }),
      );
      await sendPreparedSmsMediaAttempt({ ...target, attempt, setupSignal: signal });
      visibleReplySent = true;
    } catch (error) {
      failures.push(error);
      const unsent = error instanceof PlatformMessageNotDispatchedError;
      if (unsent) {
        void preparing?.then((late) => late.cleanupHostedMedia()).catch(() => undefined);
      }
      const [note, reason] = describeFailure(error, deadline.aborted);
      notes.add(note);
      if (turnSignal?.aborted && unsent) {
        warn("SMS reply attachment held back: the turn was stopped");
      } else {
        warn(`SMS reply attachment failed: ${reason}`);
      }
      if (turnSignal?.aborted) {
        break;
      }
    }
  }
  if (failures.length > 0 && !turnSignal?.aborted) {
    try {
      await sendSmsTextChunks({
        ...target,
        text: [...notes].join("\n"),
        setupSignal: turnSignal,
      });
      visibleReplySent = true;
    } catch (error) {
      failures.push(error);
      visibleReplySent ||= isChannelPartialDeliveryError(error);
    }
  }
  if (visibleReplySent || failures.length === 0) {
    return { visibleReplySent };
  }
  const unclear = failures.find((error) => !(error instanceof PlatformMessageNotDispatchedError));
  if (!turnSignal?.aborted) {
    throw unclear ?? failures[0];
  }
  return {
    visibleReplySent,
    ...(unclear ? { suppression: { reason: "adapter_returned_no_identity" as const } } : {}),
  };
}
