import { createHash } from "node:crypto";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeAccountId } from "../../routing/account-id.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { MsgContext } from "../templating.js";

const CHANNEL_SOURCE_TURN_ID_PREFIX = "channel-user:v1:";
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

export function shouldMintChannelSourceTurnId(ingressProvider: string | undefined): boolean {
  return !isInternalMessageChannel(ingressProvider);
}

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

type ReplyIngress = Pick<MsgContext, "InternalTurnSource" | "MessageSids" | "MessageIsBatch">;

function isSingleChannelInput(ctx: ReplyIngress): boolean {
  return !ctx.InternalTurnSource && !ctx.MessageIsBatch && (ctx.MessageSids?.length ?? 0) <= 1;
}

export function recordReplySourceTurn(
  target: ReplyIngress,
  sourceTurnId: string | undefined,
  inbound: ReplyIngress = target,
): void {
  const preset = readChannelSourceTurnId(target);
  setChannelSourceTurnId(target, sourceTurnId);
  if (!isSingleChannelInput(inbound) || !isSingleChannelInput(target)) {
    clearChannelIngressSourceTurn(target);
  } else if (!preset) {
    markChannelIngressSourceTurn(target, sourceTurnId);
  }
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

export function clearChannelIngressSourceTurn(ctx: object): void {
  const { sourceTurnId: _omitted, ...rest } = readPluginHookRunSource(ctx);
  setPluginHookRunSource(ctx, rest);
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
