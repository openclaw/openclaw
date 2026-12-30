import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { listAgentIds, resolveDefaultAgentId } from "../agents/agent-scope-config.js";
import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import { resolveConversationBindingSelection } from "../channels/conversation-binding-route-facts.js";
import type { ChannelId } from "../channels/plugins/types.public.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { isUnobservedDirectParticipant } from "../config/sessions/conversation-record-policy.js";
import { resolveCurrentConversationByDelivery } from "../config/sessions/conversation-registry.js";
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
import { getSessionBindingService } from "../infra/outbound/session-binding-service.js";
import {
  isHistoryDestinationSessionContext,
  type HistoryDestinationSessionContext,
  type OutboundSessionContext,
} from "../infra/outbound/session-context.js";
import { isSharedMainDirectAlias } from "../infra/outbound/shared-main-direct-alias.js";
import { hasReplyChannelData } from "../interactive/payload.js";
import { logWarn } from "../logger.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { resolveAgentRoute } from "../routing/resolve-route.js";
import type { RoutePeer } from "../routing/resolve-route.js";
import {
  normalizeAgentId,
  parseAgentSessionKey,
  toAgentStoreSessionKey,
} from "../routing/session-key.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import { deliveryContextKey, hasDeliveryTargetFields } from "../utils/delivery-context.shared.js";
import type { BackgroundPayloadsCommit } from "./background-result-payloads.js";
import type { BackgroundSessionResultProvenance } from "./background-session-result.js";
import { recordOnceSessionExists } from "./history-awaiting-session.js";

export type ConfirmedVisibleMessageParams = {
  config: OpenClawConfig;
  channel: ChannelId;
  to: string;
  accountId?: string;
  threadId?: string | number | null;
  route?: OutboundSessionRoute | null;
  producer?: OutboundSessionContext;
  payload: ReplyPayload;
  deliveryId: string;
  payloadIndex: number;
  signal?: AbortSignal;
  expectedGeneration?: { sessionKey?: string };
  provenance?: BackgroundSessionResultProvenance;
  displayOnly?: true;
  assertCurrent?: () => void;
  assertDirectAdapterHandoff?: () => void;
  stateDir?: string;
};

type ConfirmedDestination = { sessionKey: string; peer?: RoutePeer };

const skipped = (diagnostics: string): BackgroundPayloadsCommit => ({
  ok: true,
  skipped: true,
  diagnostics,
});

const pluginActionScope = new AsyncLocalStorage<{
  producer?: OutboundSessionContext;
  recorded: boolean;
}>();

export function runPluginActionHistoryScope<T>(
  producer: OutboundSessionContext | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return pluginActionScope.run({ producer, recorded: false }, run);
}

export function pluginActionSendRecorded(): boolean {
  return pluginActionScope.getStore()?.recorded === true;
}

export async function commitConfirmedVisibleMessage(
  params: ConfirmedVisibleMessageParams,
): Promise<BackgroundPayloadsCommit> {
  if (params.stateDir !== undefined && resolveStateDir(process.env) !== params.stateDir) {
    return skipped("state root changed after the delivery began");
  }
  const scope = pluginActionScope.getStore();
  const producer = scope?.producer ?? params.producer;
  const history = isHistoryDestinationSessionContext(producer) ? producer : undefined;
  const historySessionKey = history?.historySessionKey;
  const agentId =
    producer?.agentId ??
    parseAgentSessionKey(historySessionKey)?.agentId ??
    resolveDefaultAgentId(params.config);
  const storePath = resolveSessionStorePathCore(params.config.session?.store, { agentId });
  const toStoreKey = (requestKey: string) =>
    toAgentStoreSessionKey({ agentId, requestKey, mainKey: params.config.session?.mainKey });
  const producerKey = producer?.key ? toStoreKey(producer.key) : undefined;

  const resolved = await resolveConfirmedDestination({
    params,
    agentId,
    storePath,
    historySessionKey,
  });
  if ("skip" in resolved) {
    return skipped(resolved.skip);
  }
  const { destination, route, bindOnlyIfMissing } = resolved;
  const destinationKey = toStoreKey(destination.sessionKey);
  if (producerKey === destinationKey) {
    return { ok: true };
  }
  if (history) {
    if (!(await stillSelectsHistorySession(history))) {
      return skipped("Conversation context skipped: the conversation now uses another session.");
    }
    const ownership = await readConversationOwnership(params, destination, agentId);
    if (ownership === "unavailable") {
      return skipped("Conversation context skipped: the destination's agent is not known yet.");
    }
    if (ownership === "denied") {
      return skipped("Conversation context skipped: the destination belongs to a different agent.");
    }
  } else if (!belongsToAgent(params, destination, agentId)) {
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
  if (history && !existing) {
    recordOnceSessionExists({
      sessionKey: destinationKey,
      record: () => commitConfirmedVisibleMessage({ ...params, producer: history }),
    });
    return { ok: true, skipped: true };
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
  const { commitBackgroundPayloadsToSession } = await import("./background-result-payloads.js");
  const result = await runWithoutOwnedSessionTranscriptWrites(() =>
    commitBackgroundPayloadsToSession({
      agentId,
      sessionKey: destinationKey,
      payloads: [params.payload],
      displayOnly: params.displayOnly,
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
    scope.recorded = true;
  }
  return result;
}

async function resolveConfirmedDestination(input: {
  params: ConfirmedVisibleMessageParams;
  agentId: string;
  storePath: string;
  historySessionKey?: string;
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
  if (input.historySessionKey) {
    const discovered = await discoverRoute();
    if (!discovered) {
      return { skip: "Conversation context skipped: destination conversation is unavailable." };
    }
    const route = { ...discovered, sessionKey: input.historySessionKey };
    return { destination: route, route, bindOnlyIfMissing: "session" };
  }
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
  return pinned && pinned === sent ? { sessionKey } : undefined;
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

async function stillSelectsHistorySession({
  historySessionKey,
  historySource,
}: HistoryDestinationSessionContext) {
  if (!historySource) {
    return false;
  }
  const { conversation, boundSessionKey } = historySource;
  try {
    const current = resolveConversationBindingSelection(
      await getSessionBindingService().resolveByConversationAsync(conversation),
    );
    const selected = current.kind === "agent" ? current.sessionKey : undefined;
    return selected === boundSessionKey || selected === historySessionKey;
  } catch {
    return boundSessionKey === undefined;
  }
}

async function readConversationOwnership(
  params: ConfirmedVisibleMessageParams,
  { peer }: ConfirmedDestination,
  agentId: string,
) {
  const config = getRuntimeConfigSnapshot() ?? params.config;
  const agentIds = listAgentIds(config);
  if (agentIds.length === 1) {
    return agentIds[0] === normalizeAgentId(agentId) ? "eligible" : "denied";
  }
  if (!peer) {
    return "denied";
  }
  const { resolveConversationRouteEligibilitiesForAgent } =
    await import("../gateway/conversation-route-ownership.js");
  const [eligibility] = await resolveConversationRouteEligibilitiesForAgent({
    config,
    agentId,
    conversations: [
      {
        channel: params.channel,
        accountId: normalizeAccountId(params.accountId),
        kind: peer.kind,
        peerId: peer.id,
        target: params.to,
        ...(params.threadId == null ? {} : { threadId: String(params.threadId) }),
        routeContextObserved: true,
      },
    ],
  });
  return eligibility ?? "unavailable";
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
