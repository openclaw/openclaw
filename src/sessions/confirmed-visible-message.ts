import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveDefaultAgentId } from "../agents/agent-scope-config.js";
import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import { deliveryRoutesShareConversation } from "../channels/conversation-resolution.js";
import type { ChannelId } from "../channels/plugins/types.public.js";
import { isUnobservedDirectParticipant } from "../config/sessions/conversation-record-policy.js";
import {
  resolveCurrentConversationByDelivery,
  resolveCurrentSessionPrimaryConversation,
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

export type ConfirmedVisibleMessageParams = {
  config: OpenClawConfig;
  channel: ChannelId;
  to: string;
  accountId?: string;
  threadId?: string | number | null;
  route?: OutboundSessionRoute | null;
  expectedThreadOwnerId?: string | null;
  producer?: OutboundSessionContext;
  payload: ReplyPayload;
  deliveryId: string;
  payloadIndex: number;
  signal?: AbortSignal;
  expectedGeneration?: { sessionKey?: string };
  provenance?: BackgroundSessionResultProvenance;
  assertCurrent?: () => void;
  assertDirectAdapterHandoff?: () => void;
  stateDir?: string;
};

type ConfirmedDestination = { sessionKey: string; peer?: RoutePeer; threadOwnerId?: string | null };

const skipped = (diagnostics: string): BackgroundPayloadsCommit => ({
  ok: true,
  skipped: true,
  diagnostics,
});

const pluginActionScope = new AsyncLocalStorage<{
  producer?: OutboundSessionContext;
  handled: boolean;
}>();

export function runPluginActionHistoryScope<T>(
  producer: OutboundSessionContext | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return pluginActionScope.run({ producer, handled: false }, run);
}

export function pluginActionHistoryHandled(): boolean {
  return pluginActionScope.getStore()?.handled === true;
}

export async function commitConfirmedVisibleMessage(
  params: ConfirmedVisibleMessageParams,
): Promise<BackgroundPayloadsCommit> {
  const scope = pluginActionScope.getStore();
  const expectedOwner =
    params.expectedThreadOwnerId !== undefined
      ? params.expectedThreadOwnerId
      : params.route?.threadOwnerId;
  if (scope && expectedOwner !== undefined) {
    scope.handled = true;
  }
  if (params.stateDir !== undefined && resolveStateDir(process.env) !== params.stateDir) {
    return skipped("state root changed after the delivery began");
  }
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
  const ownerChanged =
    "Conversation context skipped: the thread owner changed or could not be confirmed.";
  if (expectedOwner !== undefined && destination.threadOwnerId !== expectedOwner) {
    return skipped(ownerChanged);
  }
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
  let existing =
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
    existing = await bindOutboundSessionEntry({
      cfg: params.config,
      channel: params.channel,
      accountId: params.accountId,
      route,
      sourceSessionKey: producerKey,
      onlyIfUnbound: expectedOwner !== undefined,
      workerGuard: { assertMutationAllowed: () => params.assertCurrent?.() },
    });
  }
  let expectedPrimaryConversationRef: string | undefined;
  if (expectedOwner !== undefined) {
    const current = existing?.sessionId
      ? await resolveCurrentSessionPrimaryConversation({
          agentId,
          storePath,
          sessionId: existing.sessionId,
          sessionKey: destinationKey,
        })
      : undefined;
    const to = (route?.to ?? params.to).trim();
    const threadId = route?.threadId ?? params.threadId;
    if (
      !current ||
      current.channel !== params.channel ||
      current.accountId !== normalizeAccountId(params.accountId) ||
      current.threadId !== String(threadId) ||
      (current.target !== to &&
        deliveryRoutesShareConversation({
          channel: params.channel,
          left: { to: current.target, threadId: current.threadId },
          right: { to, threadId, transport: true },
        }) !== true) ||
      (current.threadOwnerId ?? null) !== expectedOwner
    ) {
      return skipped(ownerChanged);
    }
    expectedPrimaryConversationRef = current.conversationRef;
  }
  const { commitBackgroundPayloadsToSession } = await import("./background-result-payloads.js");
  const result = await runWithoutOwnedSessionTranscriptWrites(() =>
    commitBackgroundPayloadsToSession({
      agentId,
      sessionKey: destinationKey,
      expectedPrimaryConversationRef,
      payloads: [params.payload],
      idempotencyKey: `outbound-delivery:${params.deliveryId}:${params.payloadIndex}`,
      provenance:
        params.provenance ??
        (producerKey ? { kind: "session", sessionKey: producerKey } : undefined),
      config: params.config,
      signal: params.signal,
      assertCurrent: params.assertCurrent,
    }),
  );
  if (scope && result.ok && !result.skipped) {
    scope.handled = true;
  }
  return result;
}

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
        route.chatType === primary.kind &&
        (params.expectedThreadOwnerId === undefined ||
          (primary.threadOwnerId ?? null) === params.expectedThreadOwnerId)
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
      destination: {
        sessionKey: local.sessionKey,
        peer: { kind: local.kind, id: local.peerId },
        threadOwnerId: local.threadOwnerId ?? null,
      },
      route: params.route,
    };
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
  if (!pinned || pinned !== sent) {
    return undefined;
  }
  if (params.expectedThreadOwnerId === undefined || !entry?.sessionId) {
    return { sessionKey };
  }
  const owner = await resolveCurrentSessionPrimaryConversation({
    agentId,
    storePath,
    sessionId: entry.sessionId,
    sessionKey,
  });
  return owner ? { sessionKey, threadOwnerId: owner.threadOwnerId ?? null } : { sessionKey };
}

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

function hasRecordablePayload(payload: ReplyPayload): boolean {
  return Boolean(
    normalizeOptionalString(payload.text) ||
    normalizeOptionalString(payload.spokenText) ||
    payload.mediaUrl ||
    payload.mediaUrls?.length ||
    payload.location,
  );
}
