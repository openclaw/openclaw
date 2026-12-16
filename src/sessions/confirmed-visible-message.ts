// Records a confirmed outbound send in the destination conversation's model history.
import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveDefaultAgentId } from "../agents/agent-scope-config.js";
import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import type { ChannelId } from "../channels/plugins/types.public.js";
import { isUnobservedDirectParticipant } from "../config/sessions/conversation-record-policy.js";
import {
  resolveCurrentConversationByDelivery,
  resolveCurrentConversationByNativeChannel,
} from "../config/sessions/conversation-registry.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  bindOutboundSessionEntry,
  resolveOutboundSessionRoute,
  type OutboundSessionRoute,
} from "../infra/outbound/outbound-session.js";
import type { OutboundSessionContext } from "../infra/outbound/session-context.js";
import { isSharedMainDirectAlias } from "../infra/outbound/shared-main-direct-alias.js";
import { hasReplyChannelData } from "../interactive/payload.js";
import { logWarn } from "../logger.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { resolveAgentRoute } from "../routing/resolve-route.js";
import type { RoutePeer } from "../routing/resolve-route.js";
import { normalizeAgentId, toAgentStoreSessionKey } from "../routing/session-key.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import { deliveryContextKey, hasDeliveryTargetFields } from "../utils/delivery-context.shared.js";
import type { BackgroundPayloadsCommit } from "./background-result-payloads.js";
import type { BackgroundSessionResultProvenance } from "./background-session-result.js";

/** Inputs describing one payload the channel confirmed as delivered. */
export type ConfirmedVisibleMessageParams = {
  config: OpenClawConfig;
  channel: ChannelId;
  to: string;
  accountId?: string;
  threadId?: string | number | null;
  /** Known destination route; `null` means the caller proved there is none. */
  route?: OutboundSessionRoute | null;
  /** The conversation whose turn produced this send, if any. */
  producer?: OutboundSessionContext;
  payload: ReplyPayload;
  /** Stable per-delivery identity; retries of the same delivery reuse it. */
  deliveryId: string;
  payloadIndex: number;
  signal?: AbortSignal;
  expectedGeneration?: { sessionKey?: string };
  /** Background producer recorded on the history row, when there is one. */
  provenance?: BackgroundSessionResultProvenance;
  assertCurrent?: () => void;
  /** Fences new route-discovery I/O, not persistence of an accepted delivery. */
  assertDirectAdapterHandoff?: () => void;
  /** State root captured when the delivery began; history never follows a later ambient root. */
  stateDir?: string;
};

type ConfirmedDestination = { sessionKey: string; peer?: RoutePeer };

const skipped = (diagnostics: string): BackgroundPayloadsCommit => ({
  ok: true,
  skipped: true,
  diagnostics,
});

// One plugin action is one visible send by the action's turn. A handler's own core-delivery
// send names that turn as its producer, and when it records the send (under the queue's own
// identity, which recovery reuses), the action's receipt commit must not add a second row.
const pluginActionScope = new AsyncLocalStorage<{
  producer?: OutboundSessionContext;
  recorded: boolean;
}>();

/** Runs a plugin action so sends inside it record under the action's producing turn, once. */
export function runPluginActionHistoryScope<T>(
  producer: OutboundSessionContext | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return pluginActionScope.run({ producer, recorded: false }, run);
}

/** True when a send inside the current plugin action was already added to history. */
export function pluginActionSendRecorded(): boolean {
  return pluginActionScope.getStore()?.recorded === true;
}

/** Commits only confirmed external output; a producing conversation already owns its own turn. */
export async function commitConfirmedVisibleMessage(
  params: ConfirmedVisibleMessageParams,
): Promise<BackgroundPayloadsCommit> {
  // Session stores resolve from the ambient root, so a moved root would record elsewhere.
  if (params.stateDir !== undefined && resolveStateDir(process.env) !== params.stateDir) {
    return skipped("state root changed after the delivery began");
  }
  const scope = pluginActionScope.getStore();
  const producer = scope?.producer ?? params.producer;
  const agentId = producer?.agentId ?? resolveDefaultAgentId(params.config);
  const storePath = resolveSessionStorePathCore(params.config.session?.store, { agentId });
  const toStoreKey = (requestKey: string) =>
    toAgentStoreSessionKey({ agentId, requestKey, mainKey: params.config.session?.mainKey });
  const producerKey = producer?.key ? toStoreKey(producer.key) : undefined;

  const resolved = await resolveConfirmedDestination({ params, agentId, storePath });
  if ("skip" in resolved) {
    return skipped(resolved.skip);
  }
  const { destination, route, bindOnlyIfMissing } = resolved;
  const destinationKey = toStoreKey(destination.sessionKey);
  if (producerKey === destinationKey) {
    return { ok: true };
  }
  if (!belongsToAgent(params, destination, agentId)) {
    return skipped("Conversation context skipped: the destination belongs to a different agent.");
  }
  if (!hasRecordablePayload(params.payload)) {
    return skipped(
      hasReplyChannelData(params.payload.channelData)
        ? "native-only payload not added to conversation"
        : "empty payload not added to conversation",
    );
  }

  params.assertCurrent?.();
  const existing =
    route && !bindOnlyIfMissing
      ? undefined
      : await readSessionEntryInWorker({
          agentId,
          sessionKey: destinationKey,
          storePath,
          readConsistency: "latest",
        });
  if (!existing && !route) {
    return { ok: false, reason: "destination conversation is unavailable" };
  }
  if (
    route &&
    (!existing ||
      (bindOnlyIfMissing === "deliveryTarget" &&
        !hasDeliveryTargetFields(deliveryContextFromSession(existing))))
  ) {
    await bindOutboundSessionEntry({
      cfg: params.config,
      channel: params.channel,
      accountId: params.accountId,
      route,
      sourceSessionKey: producerKey,
      workerGuard: { assertMutationAllowed: () => params.assertCurrent?.() },
    });
  }
  // Loaded at use: only a confirmed external send needs this commit graph (gateway media
  // helpers), and a one-shot turn would otherwise load it on its startup path.
  const { commitBackgroundPayloadsToSession } = await import("./background-result-payloads.js");
  // The destination is another conversation, so the producer's write claim must not apply.
  const result = await runWithoutOwnedSessionTranscriptWrites(() =>
    commitBackgroundPayloadsToSession({
      agentId,
      sessionKey: destinationKey,
      payloads: [params.payload],
      idempotencyKey: `outbound-delivery:${params.deliveryId}:${params.payloadIndex}`,
      // A send without a background producer names the conversation whose turn made it.
      provenance:
        params.provenance ??
        (producerKey ? { kind: "session", sessionKey: producerKey } : undefined),
      config: params.config,
      signal: params.signal,
      assertCurrent: params.assertCurrent,
    }),
  );
  if (scope && result.ok && !result.skipped) {
    scope.recorded = true;
  }
  return result;
}

// Prefers a recorded live conversation for the address, then the channel route.
// Ambiguous and unresolvable destinations are skipped with a diagnostic.
async function resolveConfirmedDestination(input: {
  params: ConfirmedVisibleMessageParams;
  agentId: string;
  storePath: string;
}): Promise<
  | {
      destination: ConfirmedDestination;
      route: OutboundSessionRoute | null | undefined;
      bindOnlyIfMissing?: "session" | "deliveryTarget";
    }
  | { skip: string }
> {
  const { params, agentId, storePath } = input;
  if (params.route) {
    return { destination: params.route, route: params.route };
  }
  const pinned = await resolvePinnedDestination(params, agentId, storePath);
  if (pinned) {
    return { destination: pinned, route: params.route };
  }
  const selection = await resolveCurrentConversationByDelivery(
    { agentId, storePath },
    {
      channel: params.channel,
      accountId: normalizeAccountId(params.accountId),
      target: params.to.trim(),
      threadId: params.threadId == null ? undefined : String(params.threadId),
    },
  );
  // `null` means the caller already proved there is no channel route.
  const discoverRoute = () =>
    params.route === null
      ? null
      : resolveOutboundSessionRoute({
          cfg: params.config,
          channel: params.channel,
          agentId,
          accountId: params.accountId,
          target: params.to,
          threadId: params.threadId,
          assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
        });
  if (selection.ambiguous) {
    const primary = selection.primaryToConfirm;
    if (primary) {
      const route = await discoverRoute();
      if (
        route?.recipientSessionExact === true &&
        route.sessionKey === primary.sessionKey &&
        route.chatType === primary.kind
      ) {
        return { destination: route, route, bindOnlyIfMissing: "session" };
      }
    }
    logWarn("Conversation context lookup is ambiguous: multiple current destinations match.");
    return { skip: "Conversation context skipped: multiple current destinations match." };
  }
  const local = selection.conversation;
  const unobservedParticipant = local && isUnobservedDirectParticipant(local);
  if (local?.sessionKey && !unobservedParticipant) {
    return {
      destination: { sessionKey: local.sessionKey, peer: { kind: local.kind, id: local.peerId } },
      route: params.route,
    };
  }
  // A DM is addressed to a user but physically delivered to its DM channel, so the
  // recorder's base channel address must still find the conversation stored under
  // the user's address by matching the channel's native conversation id.
  const nativeChannelId = local ? undefined : baseChannelNativeId(params.to, params.threadId);
  if (nativeChannelId) {
    const byNativeChannel = await resolveCurrentConversationByNativeChannel(
      { agentId, storePath },
      {
        channel: params.channel,
        accountId: normalizeAccountId(params.accountId),
        nativeChannelId,
      },
    );
    if (byNativeChannel.ambiguous) {
      logWarn("Conversation context lookup is ambiguous: multiple current destinations match.");
      return { skip: "Conversation context skipped: multiple current destinations match." };
    }
    const matched = byNativeChannel.conversation;
    if (matched?.sessionKey) {
      return {
        destination: {
          sessionKey: matched.sessionKey,
          peer: { kind: matched.kind, id: matched.peerId },
        },
        route: params.route,
      };
    }
  }
  const route = await discoverRoute();
  if (unobservedParticipant) {
    const confirmedAlias =
      route &&
      route.sessionKey === local.sessionKey &&
      isSharedMainDirectAlias({ cfg: params.config, agentId, channel: params.channel, route });
    if (!route || (route.recipientSessionExact !== true && !confirmedAlias)) {
      return {
        skip: "Conversation context skipped: the shared DM participant has no confirmed route.",
      };
    }
    // The route identifies the transcript. Don't replace its inbound address (or Home's latest DM).
    return { destination: route, route, bindOnlyIfMissing: "session" };
  }
  return route
    ? {
        destination: route,
        route,
        bindOnlyIfMissing:
          route.recipientSessionExact && route.chatType === "group" ? "deliveryTarget" : undefined,
      }
    : {
        skip: "Conversation context skipped: destination conversation could not be resolved without a network lookup.",
      };
}

// A thread-less base channel address carries only the channel's native conversation id.
const BASE_CHANNEL_TARGET_PATTERN = /^(channel|conversation|thread):(.+)$/iu;

function baseChannelNativeId(
  to: string,
  threadId: string | number | null | undefined,
): string | undefined {
  if (threadId != null) {
    return undefined;
  }
  const trimmed = to.trim();
  const prefixed = BASE_CHANNEL_TARGET_PATTERN.exec(trimmed);
  if (prefixed) {
    return normalizeOptionalString(prefixed[2]);
  }
  return /^\d+$/u.test(trimmed) ? trimmed : undefined;
}

// A caller-pinned conversation is the destination when the send went to its own address.
// This settles addresses that several current conversations share.
async function resolvePinnedDestination(
  params: ConfirmedVisibleMessageParams,
  agentId: string,
  storePath: string,
): Promise<ConfirmedDestination | undefined> {
  const pinnedKey = params.expectedGeneration?.sessionKey;
  if (!pinnedKey) {
    return undefined;
  }
  const sessionKey = toAgentStoreSessionKey({
    agentId,
    requestKey: pinnedKey,
    mainKey: params.config.session?.mainKey,
  });
  const entry = await readSessionEntryInWorker({
    sessionKey,
    storePath,
    readConsistency: "latest",
  });
  const context = deliveryContextFromSession(entry);
  if (context?.channel !== params.channel) {
    return undefined;
  }
  const pinned = deliveryAddressKey(params.channel, context);
  const sent = deliveryAddressKey(params.channel, {
    to: params.to,
    accountId: params.accountId,
    threadId: params.threadId ?? undefined,
  });
  return pinned && pinned === sent ? { sessionKey } : undefined;
}

// Normalizes one channel address so separately recorded contexts compare equal.
function deliveryAddressKey(
  channel: ChannelId,
  context: { to?: string; accountId?: string; threadId?: string | number } | undefined,
): string | undefined {
  if (!context?.to) {
    return undefined;
  }
  return deliveryContextKey({
    channel,
    to: context.to.trim(),
    accountId: normalizeAccountId(context.accountId),
    threadId: context.threadId ?? undefined,
  });
}

// A destination bound to another agent is not this agent's history to write.
function belongsToAgent(
  params: ConfirmedVisibleMessageParams,
  destination: ConfirmedDestination,
  agentId: string,
): boolean {
  return (
    normalizeAgentId(
      resolveAgentRoute({
        cfg: params.config,
        channel: params.channel,
        defaultAgentId: agentId,
        accountId: params.accountId,
        peer: destination.peer,
      }).agentId,
    ) === normalizeAgentId(agentId)
  );
}

// Text, media or a location can be shown as history; native-only data cannot.
function hasRecordablePayload(payload: ReplyPayload): boolean {
  return Boolean(
    normalizeOptionalString(payload.text) ||
    normalizeOptionalString(payload.spokenText) ||
    payload.mediaUrl ||
    payload.mediaUrls?.length ||
    payload.location,
  );
}
