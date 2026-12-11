import { createHash } from "node:crypto";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeAccountId } from "../../routing/account-id.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";

const CHANNEL_SOURCE_TURN_ID_PREFIX = "channel-user:v1:";
// Host and SDK bundles exchange these non-JSON context facts within one process.
const CHANNEL_SOURCE_TURN_ID = Symbol.for("openclaw.channelSourceTurnId");
const CHANNEL_SOURCE_TURN_SAME_THREAD_REQUIRED = Symbol.for(
  "openclaw.channelSourceTurnSameThreadRequired",
);

const PLUGIN_HOOK_RUN_SOURCE = Symbol.for("openclaw.pluginHookRunSource");

export type PluginHookRunSource = Readonly<{
  sourceTurnId?: string;
  hookIdempotencyKey?: string;
  cronOccurrenceId?: string;
}>;

type ChannelSourceTurnContext = object & {
  [CHANNEL_SOURCE_TURN_ID]?: string;
  [CHANNEL_SOURCE_TURN_SAME_THREAD_REQUIRED]?: true;
  [PLUGIN_HOOK_RUN_SOURCE]?: PluginHookRunSource;
};

/**
 * Internal-origin turns (gateway chat.send stamps the internal channel as the
 * ingress provider) carry run ids, not provider message ids. Minting a channel
 * source-turn id from them breaks the run-keyed user-turn admission guard;
 * gateway turns use fingerprint admission and client retries.
 */
export function shouldMintChannelSourceTurnId(ingressProvider: string | undefined): boolean {
  return !isInternalMessageChannel(ingressProvider);
}

/** Preserve the admitted input identity when a queued turn gets a new run ID. */
export function resolveReplySourceTurnId(params: {
  sourceTurnId?: string;
  admissionRunId?: string;
  ingressProvider?: string;
}): string | undefined {
  const sourceTurnId = normalizeOptionalString(params.sourceTurnId);
  if (sourceTurnId) {
    return sourceTurnId;
  }
  const admissionRunId = normalizeOptionalString(params.admissionRunId);
  if (!admissionRunId || !isInternalMessageChannel(params.ingressProvider)) {
    return undefined;
  }
  return admissionRunId;
}

/**
 * Identifies one inbound channel turn across shared sessions.
 * Provider message ids are not globally unique, so route scope is mandatory.
 */
export function buildChannelSourceTurnId(params: {
  provider?: string;
  accountId?: string;
  conversationId?: string;
  messageId?: string | number;
}): string | undefined {
  const provider = normalizeOptionalLowercaseString(params.provider);
  const conversationId = normalizeOptionalString(params.conversationId);
  const messageId = normalizeOptionalString(
    typeof params.messageId === "number" ? String(params.messageId) : params.messageId,
  );
  if (!provider || !conversationId || !messageId) {
    return undefined;
  }
  const digest = createHash("sha256")
    .update(
      JSON.stringify([provider, normalizeAccountId(params.accountId), conversationId, messageId]),
    )
    .digest("hex");
  return `${CHANNEL_SOURCE_TURN_ID_PREFIX}${digest}`;
}

/** Carries host-only source identity through internal context clones without public type drift. */
export function setChannelSourceTurnId(context: object, sourceTurnId: string | undefined): void {
  const scoped = context as ChannelSourceTurnContext;
  if (sourceTurnId) {
    scoped[CHANNEL_SOURCE_TURN_ID] = sourceTurnId;
  } else {
    delete scoped[CHANNEL_SOURCE_TURN_ID];
  }
}

export function readChannelSourceTurnId(context: object): string | undefined {
  return (context as ChannelSourceTurnContext)[CHANNEL_SOURCE_TURN_ID];
}

/** Carries the original channel adapter's narrowed message-action scope privately. */
export function setChannelSourceTurnSameThreadRequired(
  context: object,
  sameThreadRequired: boolean | undefined,
): void {
  const scoped = context as ChannelSourceTurnContext;
  if (sameThreadRequired === true) {
    scoped[CHANNEL_SOURCE_TURN_SAME_THREAD_REQUIRED] = true;
  } else {
    delete scoped[CHANNEL_SOURCE_TURN_SAME_THREAD_REQUIRED];
  }
}

export function readChannelSourceTurnSameThreadRequired(context: object): boolean {
  return (context as ChannelSourceTurnContext)[CHANNEL_SOURCE_TURN_SAME_THREAD_REQUIRED] === true;
}

/** Keep input identity and its narrowed channel scope together across execution handoffs. */
export function copyChannelSourceTurnContext(target: object, source: object): void {
  setChannelSourceTurnId(target, readChannelSourceTurnId(source));
  setChannelSourceTurnSameThreadRequired(target, readChannelSourceTurnSameThreadRequired(source));
  setPluginHookRunSource(target, readRunSourceCarrier(source));
}

function setPluginHookRunSource<T extends object>(
  target: T,
  source: PluginHookRunSource | undefined,
): T {
  // SAFETY: the carrier is a symbol key only this module writes; it never collides with a field.
  const scoped = target as ChannelSourceTurnContext;
  if (source?.sourceTurnId || source?.hookIdempotencyKey || source?.cronOccurrenceId) {
    scoped[PLUGIN_HOOK_RUN_SOURCE] = Object.freeze({ ...source });
  } else {
    delete scoped[PLUGIN_HOOK_RUN_SOURCE];
  }
  return target;
}

function readRunSourceCarrier(context: object): PluginHookRunSource | undefined {
  // SAFETY: only setPluginHookRunSource writes this symbol key, always as a frozen run source.
  return (context as ChannelSourceTurnContext)[PLUGIN_HOOK_RUN_SOURCE];
}

export function readPluginHookRunSource(context: object): PluginHookRunSource {
  const source = readRunSourceCarrier(context);
  return {
    ...(source?.sourceTurnId ? { sourceTurnId: source.sourceTurnId } : {}),
    ...(source?.hookIdempotencyKey ? { hookIdempotencyKey: source.hookIdempotencyKey } : {}),
    ...(source?.cronOccurrenceId ? { cronOccurrenceId: source.cronOccurrenceId } : {}),
  };
}

export function markChannelIngressSourceTurn<T extends object>(
  ctx: T,
  mintedSourceTurnId: string | undefined,
): T {
  return mintedSourceTurnId
    ? setPluginHookRunSource(ctx, {
        ...readRunSourceCarrier(ctx),
        sourceTurnId: mintedSourceTurnId,
      })
    : ctx;
}

export function carryChannelIngressSourceTurn<T extends object>(target: T, source: object): T {
  return markChannelIngressSourceTurn(target, readRunSourceCarrier(source)?.sourceTurnId);
}

function buildCronOccurrenceId(jobId: string, runningReceiptId: string | undefined) {
  return runningReceiptId
    ? `cron-occurrence:v1:${jobId}:${createHash("sha256").update(runningReceiptId).digest("hex")}`
    : undefined;
}

export function setScheduledRunHookSource<T extends object>(
  runParams: T,
  run: {
    trigger?: "cron" | "event";
    hookIdempotencyKey?: string;
    job: { id: string; state?: { runningReceiptId?: string } };
  },
): T {
  return setPluginHookRunSource(
    runParams,
    run.trigger === "event"
      ? { hookIdempotencyKey: run.hookIdempotencyKey }
      : { cronOccurrenceId: buildCronOccurrenceId(run.job.id, run.job.state?.runningReceiptId) },
  );
}

export function pluginHookRunSourceOption(context: object): {
  hookRunSource?: PluginHookRunSource;
} {
  const hookRunSource = readPluginHookRunSource(context);
  return Object.keys(hookRunSource).length > 0 ? { hookRunSource } : {};
}
