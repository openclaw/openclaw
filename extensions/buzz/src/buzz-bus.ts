import { compareEvents, finalizeEvent, verifyEvent, type Event } from "nostr-tools";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { createChannelReplayGuard } from "openclaw/plugin-sdk/persistent-dedupe";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import {
  asNonArrayRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  queryBuzzDirectoryProfiles,
  queryBuzzDirectoryRooms,
  startBuzzDirectoryRelay,
} from "./directory-relay.js";
import { BuzzDirectoryState } from "./directory-state.js";
import { inspectBuzzMentionSyntax, resolveBuzzMessageMentions } from "./mentions.js";
import {
  BUZZ_NORMAL_MESSAGE_KIND,
  BUZZ_INBOUND_MESSAGE_KINDS,
  BUZZ_TYPING_INDICATOR_KIND,
  buildBuzzMessageTags,
  parseBuzzMessageEvent,
  type BuzzInboundMessage,
} from "./message-event.js";
import {
  connectAuthenticatedBuzzRelay,
  connectAuthenticatedBuzzRelaySession,
  parseBuzzAuthTag,
} from "./relay-auth.js";
import { queryBuzzRelaySnapshot } from "./relay-subscription.js";
import {
  BUZZ_REPLAY_DISPATCH_MAX_PENDING,
  createBuzzDroppedEventRecovery,
  createBuzzReplayDispatchQueue,
  resolveBuzzRoomHistoryLimit,
} from "./replay-dispatch.js";
import { startBuzzRoomMembershipNotifications } from "./room-membership-notification.js";
import { queryBuzzRoomMemberships } from "./room-membership-query.js";
import {
  BuzzRoomArchivedError,
  createBuzzRoomMembershipTracker,
} from "./room-membership-tracker.js";
import { resolveBuzzSubscriptionBudget } from "./subscription-budget.js";
import { decodeBuzzPrivateKey, resolveBuzzPublicKey } from "./types.js";

const PRESENCE_KIND = 20_001;
const PRESENCE_HEARTBEAT_INTERVAL_MS = 30_000;
const REPLAY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REPLAY_MAX_ENTRIES = 10_000;
const REPLAY_STATE_MAX_ENTRIES = 50_000;
const REPLAY_NAMESPACE_PREFIX = "buzz.inbound-dedupe";
const THREAD_ROOT_CACHE_MAX_ENTRIES = 1_024;
const PROFILE_KIND = 0;
const AGENT_PROFILE_KIND = 10_100;
const DEFAULT_CHANNEL_ADD_POLICY = "anyone";
const CHANNEL_ADD_POLICIES = new Set(["anyone", "owner_only", "nobody"]);

function parseProfileContent(event: Event | undefined): Record<string, unknown> {
  return asNonArrayRecord(event ? safeParseJson<unknown>(event.content) : undefined);
}

function resolveProfileTags(event: Event | undefined, authTag: string[] | undefined): string[][] {
  const existingTags = event?.tags ?? [];
  if (!authTag) {
    return existingTags;
  }
  return [...existingTags.filter((tag) => tag[0] !== "auth"), authTag];
}

function hasConfiguredAuthTag(event: Event | undefined, authTag: string[] | undefined): boolean {
  if (!authTag) {
    return true;
  }
  const authTags = event?.tags.filter((tag) => tag[0] === "auth") ?? [];
  return authTags.length === 1 && JSON.stringify(authTags[0]) === JSON.stringify(authTag);
}

function buildProfileEvent(params: {
  kind: number;
  content: Record<string, unknown>;
  current?: Event;
  tags: string[][];
  secretKey: Uint8Array;
}): Event {
  const now = Math.floor(Date.now() / 1000);
  return finalizeEvent(
    {
      kind: params.kind,
      content: JSON.stringify(params.content),
      created_at: params.current ? Math.max(now, params.current.created_at + 1) : now,
      tags: params.tags,
    },
    params.secretKey,
  );
}

export interface BuzzBus {
  publicKey: string;
  directory: BuzzDirectoryState;
  refreshDirectory: () => Promise<void>;
  isBotOwnedThread: (params: {
    channelId: string;
    threadId: string;
    signal?: AbortSignal;
  }) => Promise<boolean>;
  sendText: (params: {
    channelId: string;
    text: string;
    threadId?: string;
    replyToId?: string;
  }) => Promise<string>;
  sendTyping: (params: {
    channelId: string;
    threadId?: string;
    replyToId?: string;
  }) => Promise<void>;
  close: () => Promise<void>;
}

function buildBuzzTextEvent(params: {
  secretKey: Uint8Array;
  channelId: string;
  text: string;
  threadId?: string;
  replyToId?: string;
  mentionedPubkeys?: string[];
}): Event {
  return finalizeEvent(
    {
      kind: BUZZ_NORMAL_MESSAGE_KIND,
      content: params.text,
      created_at: Math.floor(Date.now() / 1000),
      tags: buildBuzzMessageTags(params),
    },
    params.secretKey,
  );
}

export async function sendBuzzTextOneShot(params: {
  relayUrl: string;
  privateKey: string;
  authTag?: string;
  channelId: string;
  text: string;
  threadId?: string;
  replyToId?: string;
}): Promise<string> {
  const effect = captureEffectAuthority();
  const secretKey = decodeBuzzPrivateKey(params.privateKey);
  const mentionSyntax = inspectBuzzMentionSyntax(params.text);
  const needsDirectory = mentionSyntax.hasAtMention || mentionSyntax.hasExplicitIdentity;
  const signal = needsDirectory ? AbortSignal.timeout(30_000) : undefined;
  const publicKey = needsDirectory ? resolveBuzzPublicKey(params.privateKey) : "";
  const connection = {
    relayUrl: params.relayUrl,
    secretKey,
    authTag: parseBuzzAuthTag(params.authTag ?? ""),
  };
  const session = needsDirectory
    ? await connectAuthenticatedBuzzRelaySession({ ...connection, signal })
    : undefined;
  const relay = session?.relay ?? (await connectAuthenticatedBuzzRelay(connection));
  try {
    let mentionedPubkeys: string[] | undefined;
    if (session) {
      const directory = new BuzzDirectoryState({
        publicKey,
        fallbackProfileName: "OpenClaw",
        channelIds: [params.channelId],
      });
      directory.replaceMemberships(
        await queryBuzzRoomMemberships({
          relay,
          relayPublicKey: session.relayPublicKey,
          channelIds: [params.channelId],
          signal,
        }),
      );
      if (mentionSyntax.hasAtMention) {
        await queryBuzzDirectoryProfiles({
          relay,
          state: directory,
          publicKeys: directory.profilePublicKeys(),
          signal,
        });
      }
      mentionedPubkeys = resolveBuzzMessageMentions({
        text: params.text,
        members: directory.mentionMembers(params.channelId),
        senderPublicKey: publicKey,
      });
    }
    const event = buildBuzzTextEvent({ ...params, secretKey, mentionedPubkeys });
    await effect.initiate(() => {
      signal?.throwIfAborted();
      return relay.publish(event);
    });
    return event.id;
  } finally {
    relay.close();
  }
}

export async function startBuzzBus(options: {
  scheduler: PluginServiceSchedulerV1;
  accountId: string;
  relayUrl: string;
  privateKey: string;
  authTag?: string;
  channelIds: string[];
  since?: (channelId: string) => number;
  onMessage: (
    message: BuzzInboundMessage,
    bus: BuzzBus,
    signal: AbortSignal,
    assertCurrent: () => void,
    onDeferredSettlement?: (settlement: Promise<void>) => void,
  ) => Promise<void>;
  onMessageError?: (error: Error) => void;
  onFatalError?: (error: Error) => void;
  onDedupeError?: (error: Error) => void;
  onHistoryError?: (error: Error) => void;
  onRoomUnavailable?: (error: Error) => void;
  onPresenceError?: (error: Error) => void;
  profileName?: string;
  onProfilePublished?: (eventId: string) => void;
  onProfileError?: (error: Error) => void;
  onDirectoryError?: (error: Error) => void;
  onRoomDirectoryChanged?: () => void;
  signal?: AbortSignal;
}): Promise<BuzzBus> {
  const subscriptionBudget = resolveBuzzSubscriptionBudget(options.channelIds.length);
  const secretKey = decodeBuzzPrivateKey(options.privateKey);
  const publicKey = resolveBuzzPublicKey(options.privateKey);
  const authTag = parseBuzzAuthTag(options.authTag ?? "");
  const sessionStartedAt = Math.floor(Date.now() / 1000);
  const lifecycleAbort = new AbortController();
  const presenceScheduler = options.scheduler.scope();
  const signal = AbortSignal.any([
    lifecycleAbort.signal,
    presenceScheduler.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  const reportFatalError = (error: Error) => {
    if (signal.aborted) {
      return;
    }
    lifecycleAbort.abort(error);
    options.onFatalError?.(error);
  };
  const replayGuard = createChannelReplayGuard<Event>({
    dedupe: {
      pluginId: "buzz",
      namespacePrefix: REPLAY_NAMESPACE_PREFIX,
      ttlMs: REPLAY_TTL_MS,
      memoryMaxSize: REPLAY_MAX_ENTRIES,
      stateMaxEntries: REPLAY_STATE_MAX_ENTRIES,
      onDiskError: (error) => {
        options.onDedupeError?.(error instanceof Error ? error : new Error(String(error)));
      },
    },
    buildReplayKey: (event) => event.id,
    namespace: () => options.accountId,
  });
  const { relay, relayPublicKey } = await connectAuthenticatedBuzzRelaySession({
    relayUrl: options.relayUrl,
    secretKey,
    authTag,
    signal,
  });
  const dispatchQueue = createBuzzReplayDispatchQueue({
    onTaskError: (error) => {
      if (error instanceof BuzzRoomArchivedError) {
        return;
      }
      options.onMessageError?.(error instanceof Error ? error : new Error(String(error)));
    },
  });
  const directory = new BuzzDirectoryState({
    publicKey,
    fallbackProfileName: options.profileName ?? "OpenClaw",
    channelIds: options.channelIds,
    profileLimit: subscriptionBudget.profileLimit,
  });
  let directoryRelay: ReturnType<typeof startBuzzDirectoryRelay> | undefined;
  let profileTask: Promise<void> | undefined;
  async function syncProfile(): Promise<string | undefined> {
    const displayName = options.profileName?.trim() ?? "";
    if (!displayName) {
      return undefined;
    }

    signal.throwIfAborted();
    const currentProfiles = new Map<number, Event>();
    await queryBuzzRelaySnapshot({
      relay,
      filters: [
        { kinds: [PROFILE_KIND], authors: [publicKey], limit: 1 },
        { kinds: [AGENT_PROFILE_KIND], authors: [publicKey], limit: 1 },
      ],
      signal,
      timeoutMessage: "Timed out loading current Buzz profile",
      abortMessage: "Buzz profile query aborted",
      failureMessage: "Buzz profile query failed",
      closeReason: "profile query complete",
      closeMessage: (reason) => `Buzz profile query closed: ${reason}`,
      onEvent: (event) => {
        const current = currentProfiles.get(event.kind);
        if (!current || compareEvents(event, current) < 0) {
          currentProfiles.set(event.kind, event);
        }
      },
      result: () => currentProfiles,
      onTimeout: reportFatalError,
    });
    signal.throwIfAborted();
    const currentMetadata = currentProfiles.get(PROFILE_KIND);
    const currentAgentProfile = currentProfiles.get(AGENT_PROFILE_KIND);
    const metadataContent = parseProfileContent(currentMetadata);
    const agentContent = parseProfileContent(currentAgentProfile);
    const resolvedDisplayName =
      normalizeOptionalString(metadataContent.display_name) ??
      normalizeOptionalString(agentContent.display_name) ??
      normalizeOptionalString(agentContent.name) ??
      displayName;
    const events: Event[] = [];

    if (
      metadataContent.display_name !== resolvedDisplayName ||
      !hasConfiguredAuthTag(currentMetadata, authTag)
    ) {
      metadataContent.display_name = resolvedDisplayName;
      events.push(
        buildProfileEvent({
          kind: PROFILE_KIND,
          content: metadataContent,
          current: currentMetadata,
          tags: resolveProfileTags(currentMetadata, authTag),
          secretKey,
        }),
      );
    }

    let agentProfileChanged = false;
    if (!normalizeOptionalString(agentContent.name)) {
      agentContent.name = resolvedDisplayName;
      agentProfileChanged = true;
    }
    if (!normalizeOptionalString(agentContent.display_name)) {
      agentContent.display_name = resolvedDisplayName;
      agentProfileChanged = true;
    }
    if (
      typeof agentContent.channel_add_policy !== "string" ||
      !CHANNEL_ADD_POLICIES.has(agentContent.channel_add_policy)
    ) {
      agentContent.channel_add_policy = DEFAULT_CHANNEL_ADD_POLICY;
      agentProfileChanged = true;
    }
    if (agentProfileChanged) {
      events.push(
        buildProfileEvent({
          kind: AGENT_PROFILE_KIND,
          content: agentContent,
          current: currentAgentProfile,
          tags: currentAgentProfile?.tags ?? [],
          secretKey,
        }),
      );
    }

    const lastEvent = events.at(-1);
    if (!lastEvent) {
      return undefined;
    }
    for (const event of events) {
      signal.throwIfAborted();
      await relay.publish(event);
    }
    signal.throwIfAborted();
    return lastEvent.id;
  }
  let membershipTracker: Awaited<ReturnType<typeof createBuzzRoomMembershipTracker>> | undefined;
  const droppedEvents = createBuzzDroppedEventRecovery({
    recover: async (channelId, range) => await membershipTracker?.recoverHistory(channelId, range),
    signal,
  });
  const threadRoots = new Map<string, { channelId: string; isBotOwned: boolean }>();
  const rememberThreadRoot = (event: Event) => {
    const root = parseBuzzMessageEvent(event);
    if (!root || root.threadId || !verifyEvent(event)) {
      return;
    }
    threadRoots.set(event.id, {
      channelId: root.channelId.toLowerCase(),
      isBotOwned: event.pubkey === publicKey,
    });
    pruneMapToMaxSize(threadRoots, THREAD_ROOT_CACHE_MAX_ENTRIES);
  };
  const bus: BuzzBus = {
    publicKey,
    directory,
    refreshDirectory: async () => await directoryRelay?.refreshRooms(options.channelIds),
    isBotOwnedThread: async ({ channelId, threadId, signal: roomSignal }) => {
      const lookupSignal = roomSignal ?? signal;
      lookupSignal.throwIfAborted();
      if (!threadRoots.has(threadId)) {
        try {
          await queryBuzzRelaySnapshot({
            relay,
            filters: [{ ids: [threadId], kinds: [...BUZZ_INBOUND_MESSAGE_KINDS], limit: 1 }],
            signal: lookupSignal,
            timeoutMessage: "Timed out loading Buzz thread root",
            abortMessage: "Buzz thread root query aborted",
            failureMessage: "Buzz thread root query failed",
            closeReason: "thread root loaded",
            closeMessage: (reason) => `Buzz thread root query closed: ${reason}`,
            onEvent: (event) => {
              if (event.id === threadId) {
                rememberThreadRoot(event);
              }
            },
            result: () => {},
            onTimeout: reportFatalError,
          });
        } catch (error) {
          lookupSignal.throwIfAborted();
          options.onMessageError?.(
            error instanceof Error
              ? error
              : new Error("Buzz thread root query failed", { cause: error }),
          );
          return false;
        }
      }
      lookupSignal.throwIfAborted();
      const root = threadRoots.get(threadId);
      return root?.channelId === channelId && root.isBotOwned;
    },
    sendText: async ({ channelId, text, threadId, replyToId }) => {
      const effect = captureEffectAuthority();
      signal.throwIfAborted();
      const mentionSyntax = inspectBuzzMentionSyntax(text);
      const mentionedPubkeys =
        mentionSyntax.hasAtMention || mentionSyntax.hasExplicitIdentity
          ? resolveBuzzMessageMentions({
              text,
              members: directory.mentionMembers(channelId),
              senderPublicKey: publicKey,
            })
          : [];
      const event = buildBuzzTextEvent({
        secretKey,
        channelId,
        text,
        threadId,
        replyToId,
        mentionedPubkeys,
      });
      await effect.initiate(() => {
        signal.throwIfAborted();
        return relay.publish(event);
      });
      rememberThreadRoot(event);
      return event.id;
    },
    sendTyping: async ({ channelId, threadId, replyToId }) => {
      if (signal.aborted || !relay.connected) {
        return;
      }
      const event = finalizeEvent(
        {
          kind: BUZZ_TYPING_INDICATOR_KIND,
          content: "",
          created_at: Math.floor(Date.now() / 1000),
          tags: buildBuzzMessageTags({ channelId, threadId, replyToId }),
        },
        secretKey,
      );
      await captureEffectAuthority().initiate(() => {
        signal.throwIfAborted();
        return relay.send(JSON.stringify(["EVENT", event]));
      });
    },
    close: async () => {
      lifecycleAbort.abort(new Error("Buzz bus closed"));
      presenceScheduler.beginClose();
      await dispatchQueue.close();
      directoryRelay?.close();
      replayGuard.clearMemory();
      threadRoots.clear();
      relay.close();
      await membershipTracker?.close();
      await Promise.all([presenceScheduler.stop(), profileTask]);
    },
  };

  try {
    await queryBuzzDirectoryRooms({
      relay,
      relayPublicKey,
      state: directory,
      channelIds: options.channelIds,
      signal,
    });
    const activeChannelIds = directory.activeRoomIds();
    directoryRelay = startBuzzDirectoryRelay({
      relay,
      relayPublicKey,
      state: directory,
      signal,
      onError: options.onDirectoryError,
      onFatalError: reportFatalError,
      onRoomChanged: (channelId) => {
        membershipTracker?.setArchived(channelId, directory.isRoomArchived(channelId));
        options.onRoomDirectoryChanged?.();
      },
    });
    startBuzzRoomMembershipNotifications({
      relay,
      relayPublicKey,
      botPublicKey: publicKey,
      configuredRoomIds: options.channelIds,
      since: sessionStartedAt,
      signal,
      onNotification: (notification) =>
        membershipTracker?.handleNotification(notification) ?? false,
      onFatalError: reportFatalError,
    });
    membershipTracker =
      options.channelIds.length > 0
        ? await createBuzzRoomMembershipTracker({
            relay,
            relayPublicKey,
            channelIds: activeChannelIds,
            botPublicKey: publicKey,
            since: sessionStartedAt,
            messageSince: (channelId) => options.since?.(channelId) ?? sessionStartedAt,
            messageLimit: resolveBuzzRoomHistoryLimit(options.channelIds.length),
            reserveDispatchCapacity: (slots) => dispatchQueue.reserveCapacity(slots),
            onHistoryError: options.onHistoryError,
            onRoomUnavailable: options.onRoomUnavailable,
            onMessageEvent: (event, isMember, roomSignal, reservation) => {
              if (roomSignal.aborted) {
                return;
              }
              if (event.pubkey === publicKey) {
                rememberThreadRoot(event);
                return;
              }
              const message = parseBuzzMessageEvent(event);
              if (!message || !isMember(message.channelId, event.pubkey)) {
                return;
              }
              const enqueueDelivery = (
                targetQueue: Pick<typeof dispatchQueue, "enqueue">,
                deliveryMode: { allowInflightRetry: boolean; isReservation: boolean },
              ) => {
                const admission = targetQueue.enqueue(async () => {
                  let handoffSlot: (() => void) | undefined;
                  const dispatchSlotReleased = new Promise<void>((resolve) => {
                    handoffSlot = resolve;
                  });
                  const deliver = async () => {
                    const assertCurrent = () => {
                      roomSignal.throwIfAborted();
                      if (!isMember(message.channelId, event.pubkey)) {
                        throw new Error("Buzz sender is no longer a room member");
                      }
                    };
                    assertCurrent();
                    let deferredSettlement: Promise<void> | undefined;
                    await options.onMessage(
                      message,
                      bus,
                      roomSignal,
                      assertCurrent,
                      (settlement) => {
                        deferredSettlement = settlement;
                        handoffSlot?.();
                      },
                    );
                    if (deferredSettlement) {
                      await deferredSettlement;
                    }
                  };
                  const runReplay = async () => {
                    const result = await replayGuard.processGuarded(event, deliver);
                    if (deliveryMode.allowInflightRetry && result.kind === "inflight") {
                      handoffSlot?.();
                      try {
                        await result.pending;
                      } catch (error) {
                        if (error instanceof BuzzRoomArchivedError && !roomSignal.aborted) {
                          enqueueDelivery(dispatchQueue, {
                            allowInflightRetry: true,
                            isReservation: false,
                          });
                        }
                      }
                    }
                  };
                  const pendingReplay = runReplay().catch((error: unknown) => {
                    if (error instanceof BuzzRoomArchivedError) {
                      return;
                    }
                    options.onMessageError?.(
                      error instanceof Error ? error : new Error(String(error)),
                    );
                  });
                  await Promise.race([pendingReplay, dispatchSlotReleased]);
                });
                if (admission !== "overflow") {
                  return;
                }
                if (deliveryMode.isReservation) {
                  options.onHistoryError?.(
                    new Error(
                      `Buzz room ${message.channelId} returned more history than the ${BUZZ_REPLAY_DISPATCH_MAX_PENDING}-message pending limit allows`,
                    ),
                  );
                  return;
                }
                droppedEvents.record(message.channelId, event.created_at);
              };
              enqueueDelivery(reservation ?? dispatchQueue, {
                allowInflightRetry: Boolean(reservation),
                isReservation: Boolean(reservation),
              });
            },
            onFatalError: reportFatalError,
            onMembershipsChanged: (memberships) => {
              if (directory.replaceMemberships(memberships)) {
                directoryRelay?.replaceProfilePublicKeys(directory.profilePublicKeys());
              }
            },
            onRoomMetadataChanged: async (channelId, roomSignal) =>
              directoryRelay?.refreshRoom(channelId, roomSignal),
            onDirectoryError: options.onDirectoryError,
            signal,
          })
        : undefined;
    await membershipTracker?.start();
    directory.replaceMemberships(membershipTracker?.memberships() ?? new Map());
    directoryRelay.replaceProfilePublicKeys(directory.profilePublicKeys());
    droppedEvents.start();
    void membershipTracker?.catchUpHistory();
    let presenceErrorReported = false;
    presenceScheduler.schedule({
      id: "presence",
      delayMs: 0,
      everyMs: PRESENCE_HEARTBEAT_INTERVAL_MS,
      run: async () => {
        try {
          await relay.publish(
            finalizeEvent(
              {
                kind: PRESENCE_KIND,
                content: "online",
                created_at: Math.floor(Date.now() / 1000),
                tags: [],
              },
              secretKey,
            ),
          );
          presenceErrorReported = false;
        } catch (error) {
          if (signal.aborted) {
            return;
          }
          const failure =
            error instanceof Error
              ? error
              : new Error("Buzz presence heartbeat failed", { cause: error });
          if (failure.message === "publish timed out") {
            reportFatalError(failure);
          } else if (!presenceErrorReported) {
            presenceErrorReported = true;
            options.onPresenceError?.(failure);
          }
        }
      },
    });
    if (options.profileName?.trim()) {
      profileTask = syncProfile()
        .then((eventId) => {
          if (!signal.aborted && eventId !== undefined) {
            options.onProfilePublished?.(eventId);
          }
        })
        .catch((error: unknown) => {
          if (signal.aborted) {
            return;
          }
          options.onProfileError?.(
            error instanceof Error
              ? error
              : new Error("Buzz profile sync failed", { cause: error }),
          );
        });
    }

    return bus;
  } catch (error) {
    lifecycleAbort.abort(error);
    presenceScheduler.beginClose();
    await dispatchQueue.close();
    directoryRelay?.close();
    relay.close();
    await presenceScheduler.stop();
    throw error;
  }
}
