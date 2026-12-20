import type {
  ConversationListParams,
  ConversationListResult,
} from "../../packages/gateway-protocol/src/schema/agent.js";
import { resolveChannelAccount } from "../channels/account-resolution.js";
import type { ChannelThreadListing } from "../channels/plugins/types.adapters.js";
import type { ChannelDirectoryEntry } from "../channels/plugins/types.core.js";
import type { AnyChannelPlugin } from "../channels/plugins/types.plugin.js";
import {
  buildConversationIdentity,
  type ConversationIdentity,
} from "../config/sessions/conversation-identity.js";
import {
  listConversations,
  registerConversationAddresses,
  prepareConversationRegistryScope,
  type ConversationRecord,
  type PreparedConversationRegistryScope,
} from "../config/sessions/conversation-registry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveOutboundChannelPlugin } from "../infra/outbound/channel-resolution.js";
import { resolveOutboundSessionRoute } from "../infra/outbound/outbound-session.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { defaultRuntime } from "../runtime.js";
import { ConversationInputError } from "./conversation-errors.js";
import {
  resolveConversationRouteEligibilitiesForAgent,
  prepareConversationRouteEligibilitiesForAgent,
} from "./conversation-route-ownership.js";

const log = createSubsystemLogger("gateway/conversations");

function matchesThreadOwner(row: ConversationRecord, listing: ChannelThreadListing) {
  // A legacy session has no evidence of which bot owned its private address.
  // It cannot lend a label to, or prevent an import for, a namespaced listing.
  return row.threadOwnerId === listing.threadOwnerId;
}

type DirectoryScope = {
  config: OpenClawConfig;
  agentId: string;
  plugin: AnyChannelPlugin;
  accountId: string;
};

async function resolveDirectoryIdentity(
  params: DirectoryScope,
  entry: ChannelDirectoryEntry,
  threadSource?: "imported" | "observed" | "listing",
  threadOwnerId?: string,
) {
  const { plugin, accountId } = params;
  const target = entry.id.trim();
  const source = threadSource === "listing" ? undefined : threadSource;
  const display = entry.name?.trim() || entry.handle?.trim() || undefined;
  const route = await resolveOutboundSessionRoute({
    cfg: params.config,
    channel: plugin.id,
    plugin,
    agentId: params.agentId,
    accountId,
    target,
    resolvedTarget: {
      to: target,
      kind: entry.kind,
      ...(display ? { display } : {}),
      source: "directory",
      resolutionSource: "directory",
    },
  });
  if (!route) {
    return null;
  }
  return buildConversationIdentity({
    channel: plugin.id,
    accountId,
    kind: route.chatType,
    peerId: route.from,
    deliveryTarget: route.to,
    ...(route.threadId !== undefined ? { threadId: route.threadId } : {}),
    ...(route.peer.kind === "direct"
      ? { nativeDirectUserId: route.peer.id }
      : { nativeChannelId: route.peer.id }),
    ...(display && (!threadSource || threadSource === "imported") ? { label: display } : {}),
    ...(source || threadOwnerId
      ? {
          metadata: {
            ...(source ? { threadSource: source } : {}),
            ...(threadOwnerId ? { threadOwnerId } : {}),
          },
        }
      : {}),
  });
}

export async function registerConfirmedThread(
  params: DirectoryScope & {
    entry: ChannelDirectoryEntry & { threadId: string };
    assertCurrent: () => void;
  },
) {
  params.assertCurrent();
  const observedAt = Date.now();
  const identity = await resolveDirectoryIdentity(
    params,
    params.entry,
    "observed",
    params.entry.threadOwnerId,
  );
  if (!identity || identity.threadId !== params.entry.threadId) {
    throw new Error("A confirmed thread could not be routed to its original address.");
  }
  const prepared = await prepareConversationRouteEligibilitiesForAgent({
    config: params.config,
    agentId: params.agentId,
    conversations: [
      { ...identity, target: identity.deliveryTarget, threadOwnerId: params.entry.threadOwnerId },
    ],
  });
  try {
    const authorize = () => {
      params.assertCurrent();
      if (prepared.read()[0] !== "eligible") {
        throw new Error("The selected agent does not own this thread.");
      }
      return [true];
    };
    authorize();
    const scope = await prepareConversationRegistryScope(params);
    await registerConversationAddresses(scope, [identity], observedAt, authorize, {
      query: { conversationRef: identity.conversationRef },
      preserveExisting: true,
    });
  } finally {
    prepared.dispose();
  }
}

type ThreadImportTargets = Map<string, { threadId: string; identity: ConversationIdentity }>;

async function planThreadImport(
  scope: PreparedConversationRegistryScope,
  listing: ChannelThreadListing,
  wanted: ThreadImportTargets,
  channel: string,
  accountId: string,
) {
  // Sessions can carry the thread separately from the parent. Match the channel's
  // resolved address so importing the embedded form preserves the original ref and label.
  const known = new Set<string>();
  // Configuration, bindings and the channel cache are visible before the
  // first list. Import must give the same preview before and after that read.
  for (const candidate of listing.entries) {
    const entry = listing.resolve({ target: candidate.id.trim() });
    if (entry && wanted.get(entry.target)?.threadId === entry.threadId) {
      known.add(entry.target);
    }
  }
  // A channel may encode a thread in the peer, the target, or a separate ID.
  // Narrow the storage read before loading session details, then verify the parent below.
  const routed = [...wanted.values()];
  const candidates = await listConversations(scope, {
    channel,
    threadAddresses: {
      accountId,
      threadIds: routed.map(({ threadId }) => threadId),
      targets: [
        ...new Set([
          ...wanted.keys(),
          ...routed.flatMap(({ identity }) => {
            const { deliveryTarget, peerId, threadId } = identity;
            if (listing.resolve({ target: deliveryTarget })) {
              return [deliveryTarget];
            }
            // An adapter can carry the only thread address in the peer.
            // Never expand that lookup to all sessions on the parent.
            return threadId ? [] : [peerId];
          }),
        ]),
      ],
    },
  });
  const matchTarget = (row: ConversationRecord) => {
    if (
      row.channel !== channel ||
      row.accountId !== accountId ||
      !matchesThreadOwner(row, listing)
    ) {
      return undefined;
    }
    const entry = listing.resolve(row);
    return entry && wanted.get(entry.target)?.threadId === entry.threadId
      ? entry.target
      : undefined;
  };
  // Only the channel can match a qualified alias to its parent. Hydrate routes
  // for those refs and recheck the addresses after the worker read.
  const matches = new Map<string, string>();
  for (const row of candidates) {
    const target = matchTarget(row);
    if (target) {
      matches.set(row.conversationRef, target);
    }
  }
  const saved = matches.size
    ? await listConversations(scope, { channel, conversationRefs: [...matches.keys()] })
    : [];
  if (
    saved.length !== matches.size ||
    saved.some(
      (row) =>
        !matches.has(row.conversationRef) || matches.get(row.conversationRef) !== matchTarget(row),
    )
  ) {
    throw new Error("The directory changed during import. Preview the import again.");
  }
  for (const target of matches.values()) {
    known.add(target);
  }
  return {
    targets: [...wanted.keys()],
    saved,
    alreadyKnown: known.size,
    missing: [...wanted].flatMap(([target, { identity }]) => (known.has(target) ? [] : [identity])),
  };
}

function projectThreadPage(
  rows: readonly ConversationRecord[],
  listing: ChannelThreadListing,
  limit: number,
  pageToken?: string,
): ConversationListResult {
  type ThreadAddress = NonNullable<ReturnType<ChannelThreadListing["resolve"]>>;
  const byTarget = new Map<string, { row: ConversationRecord; entry: ThreadAddress }>();
  for (const row of rows) {
    const entry = listing.resolve(row);
    if (!entry) {
      continue;
    }
    const previous = byTarget.get(entry.target)?.row;
    if (
      previous &&
      (previous.observedFromSession === row.observedFromSession
        ? previous.lastSeenAt >= row.lastSeenAt
        : previous.observedFromSession)
    ) {
      continue;
    }
    byTarget.set(entry.target, { row, entry });
  }
  const sorted = [...byTarget.values()].toSorted(({ entry: a }, { entry: b }) =>
    a.target < b.target ? -1 : a.target > b.target ? 1 : 0,
  );
  const start = pageToken
    ? sorted.findIndex(({ row }) => row.conversationRef === pageToken) + 1
    : 0;
  if (pageToken && start === 0) {
    throw new ConversationInputError(
      "This thread page token is no longer valid here. Start a new thread listing.",
    );
  }
  const conversations = sorted
    .slice(start, start + limit)
    .map<ConversationListResult["conversations"][number]>(({ row, entry }) => ({
      conversationRef: row.conversationRef,
      channel: row.channel,
      accountId: row.accountId,
      kind: row.kind,
      target: entry.target,
      threadId: entry.threadId,
      label: entry.name ?? row.label,
      firstSeenAt: row.firstSeenAt,
      lastSeenAt: row.lastSeenAt,
      thread: {
        source:
          entry.source ?? (row.observedFromSession ? "session" : (row.threadSource ?? "registry")),
        observedAt:
          row.observedFromSession || row.threadSource === "observed"
            ? Math.max(row.lastSeenAt, entry.observedAt ?? row.lastSeenAt)
            : entry.observedAt,
        closed: entry.closed,
        hidden: entry.hidden,
      },
    }));
  const hasMore = start + limit < sorted.length;
  return {
    conversations,
    threads: {
      parent: listing.parent,
      partial: true,
      hasMore,
      ...(hasMore ? { nextPageToken: conversations.at(-1)?.conversationRef } : {}),
    },
  };
}

export async function runGatewayConversationList(params: {
  config: OpenClawConfig;
  readCurrentConfig?: () => OpenClawConfig;
  agentId: string;
  channel?: string;
  query?: string;
  threads?: ConversationListParams["threads"];
  operatorId?: string;
  assertMutationCurrent?: () => void;
  limit: number;
}): Promise<ConversationListResult> {
  const query = params.query?.trim() || undefined;
  const threads = params.threads;
  const batch = threads?.import;
  if (batch && (threads?.pageToken || threads?.notice)) {
    throw new ConversationInputError(
      "Import threads separately from listing or acknowledging a page.",
    );
  }
  if (
    threads &&
    (!params.channel || query || !threads.accountId.trim() || !threads.parent.trim())
  ) {
    throw new ConversationInputError(
      "Thread listings require a channel, account and parent. Omit the search query.",
    );
  }
  const importEntries = batch?.entries.map((entry) => {
    const id = entry.id.trim();
    const name = entry.name?.trim();
    if (!id || name === "") {
      throw new ConversationInputError(
        "Give each thread a nonblank ID. Omit its name or supply a nonblank name.",
      );
    }
    return name === undefined ? { id } : { id, name };
  });
  const scope = await prepareConversationRegistryScope(params);
  let listing: ChannelThreadListing | undefined;
  const assertScopeCurrent = () => {
    if (params.readCurrentConfig && params.readCurrentConfig() !== params.config) {
      throw new Error(
        "The thread directory changed during discovery. Retry with the current account.",
      );
    }
  };
  const assertMutationCurrent = () => {
    assertScopeCurrent();
    params.assertMutationCurrent?.();
  };
  let discoveryChannel: string | undefined;
  let registeredConversations: ConversationRecord[] | undefined;
  const discovery = { refs: new Set<string>(), routesComplete: true };
  const plugin = params.channel
    ? resolveOutboundChannelPlugin({ channel: params.channel, cfg: params.config })
    : undefined;
  const directory = plugin?.directory;
  if (params.channel) {
    discoveryChannel = directory && plugin ? plugin.id : params.channel.trim().toLowerCase();
    if (plugin && directory) {
      const identities = new Map<string, ConversationIdentity>();
      const wanted: ThreadImportTargets | undefined = batch ? new Map() : undefined;
      for (const accountId of new Set(
        plugin.config.listAccountIds(params.config).filter(Boolean),
      )) {
        if (threads && threads.accountId !== accountId) {
          continue;
        }
        const account = await resolveChannelAccount({ plugin, cfg: params.config, accountId });
        if (plugin.config.isEnabled?.(account, params.config) === false) {
          continue;
        }
        if (
          plugin.config.isConfigured &&
          !(await plugin.config.isConfigured(account, params.config))
        ) {
          continue;
        }
        const input = {
          cfg: params.config,
          accountId,
          ...(query ? { query } : {}),
          limit: params.limit,
          runtime: defaultRuntime,
        };
        if (threads) {
          const request = {
            cfg: params.config,
            accountId,
            parent: threads.parent,
            assertCurrent: assertMutationCurrent,
            // Construct the error here so a separately bundled plugin uses the Gateway's class.
            inputError: (message: string) => new ConversationInputError(message),
          };
          if (threads.notice === "acknowledge") {
            if (!params.operatorId || threads.pageToken || !directory.acknowledgeThreadNotice) {
              throw new ConversationInputError(
                "Acknowledge a thread notice as the same operator without a page token.",
              );
            }
            assertMutationCurrent();
            await directory.acknowledgeThreadNotice({ ...request, operatorId: params.operatorId });
            return { conversations: [] };
          }
          listing = await directory.prepareThreadListing?.({ ...request, agentId: params.agentId });
          assertScopeCurrent();
          if (!listing) {
            throw new ConversationInputError(
              "This channel does not support listing known threads.",
            );
          }
        }
        const listPeersLive = directory?.listPeersLive;
        const listGroupsLive = directory?.listGroupsLive;
        const listLiveDirectoryEntries = async (
          kind: "peers" | "groups",
          run: () => Promise<ChannelDirectoryEntry[]>,
        ): Promise<ChannelDirectoryEntry[]> => {
          try {
            return await run();
          } catch (error) {
            log.warn("live directory discovery failed; using configured entries", {
              channel: plugin.id,
              accountId,
              kind,
              error: formatErrorMessage(error),
            });
            return [];
          }
        };
        if (batch && !listing?.resolveImport) {
          throw new ConversationInputError("This conversation cannot import the selected threads.");
        }
        const imported = importEntries && (await listing?.resolveImport?.(importEntries));
        if (batch && (!imported?.length || imported.length !== batch.entries.length)) {
          throw new Error("The directory did not resolve every thread. Preview the import again.");
        }
        const discovered =
          imported ??
          listing?.entries ??
          (
            await Promise.all([
              directory?.listPeers?.(input) ?? [],
              listPeersLive ? listLiveDirectoryEntries("peers", () => listPeersLive(input)) : [],
              directory?.listGroups?.(input) ?? [],
              listGroupsLive ? listLiveDirectoryEntries("groups", () => listGroupsLive(input)) : [],
            ])
          ).flat();
        const entries = new Map<string, ChannelDirectoryEntry>();
        for (const entry of discovered) {
          const key = `${entry.kind}\u0000${entry.id.trim()}`;
          const old = entries.get(key);
          if (batch && old?.name) {
            if (entry.name && old.name !== entry.name) {
              throw new ConversationInputError(
                "Two names were supplied for the same thread. Choose one name.",
              );
            }
            continue;
          }
          entries.set(key, entry);
        }
        for (const entry of entries.values()) {
          const target = entry.id.trim();
          const expected = target ? listing?.resolve({ target }) : undefined;
          if (!target || (listing && !expected)) {
            discovery.routesComplete = false;
            continue;
          }
          const identity = await resolveDirectoryIdentity(
            { config: params.config, agentId: params.agentId, plugin, accountId },
            entry,
            batch ? "imported" : listing ? "listing" : undefined,
            listing ? listing.threadOwnerId : entry.threadOwnerId,
          );
          if (!identity) {
            discovery.routesComplete = false;
            continue;
          }
          if (listing && expected) {
            const resolved = listing.resolve({
              target: identity.deliveryTarget,
              peerId: identity.peerId,
              threadId: identity.threadId,
            });
            if (resolved?.target !== expected.target || resolved.threadId !== expected.threadId) {
              discovery.routesComplete = false;
              continue;
            }
            if (wanted) {
              if (wanted.has(resolved.target)) {
                throw new Error("The requested thread changed during import. Preview it again.");
              }
              wanted.set(resolved.target, { threadId: resolved.threadId, identity });
            }
          }
          identities.set(identity.conversationRef, identity);
        }
        if (batch && identities.size !== entries.size) {
          throw new Error("Some threads could not be routed. Check the parent and each thread ID.");
        }
      }
      const discoveredIdentities = [...identities.values()];
      if (threads) {
        assertScopeCurrent();
      }
      const plan =
        threads && wanted && listing
          ? await planThreadImport(scope, listing, wanted, discoveryChannel, threads.accountId)
          : undefined;
      const routeConfig = params.readCurrentConfig?.() ?? params.config;
      const prepared = await prepareConversationRouteEligibilitiesForAgent({
        config: routeConfig,
        agentId: params.agentId,
        conversations: [
          ...discoveredIdentities.map((identity) => ({
            ...identity,
            target: identity.deliveryTarget,
            ...(typeof identity.metadata?.threadOwnerId === "string"
              ? { threadOwnerId: identity.metadata.threadOwnerId }
              : {}),
          })),
          ...(plan?.saved ?? []),
        ],
      });
      const indexes = new Map(
        discoveredIdentities.map((identity, index) => [identity.conversationRef, index]),
      );
      try {
        if (batch && listing && plan) {
          const verify = () => {
            assertScopeCurrent();
            const eligibility = prepared.read();
            if (eligibility.includes("denied")) {
              throw new ConversationInputError(
                "An imported thread is unavailable to this agent. Check its account and routing.",
              );
            }
            if (
              eligibility.length !== plan.saved.length + discoveredIdentities.length ||
              eligibility.includes("unavailable")
            ) {
              throw new Error("Conversation route ownership is temporarily unavailable");
            }
          };
          verify();
          if (batch.apply && plan.missing.length) {
            await registerConversationAddresses(
              scope,
              plan.missing,
              Date.now(),
              (candidates) => {
                assertMutationCurrent();
                verify();
                return candidates.map(() => true);
              },
              { preserveExisting: true },
            );
          }
          return {
            conversations: [],
            threads: {
              parent: listing.parent,
              partial: true,
              hasMore: false,
              import: {
                targets: plan.targets,
                duplicates: batch.entries.length - plan.targets.length,
                alreadyKnown: plan.alreadyKnown,
                applied: batch.apply,
              },
            },
          };
        }
        registeredConversations = await registerConversationAddresses(
          scope,
          discoveredIdentities,
          Date.now(),
          (candidates) => {
            params.assertMutationCurrent?.();
            if ((params.readCurrentConfig?.() ?? params.config) !== routeConfig) {
              return candidates.map(() => false);
            }
            const all = prepared.read();
            const eligibility = candidates.map(
              (identity) => all[indexes.get(identity.conversationRef) ?? -1] ?? "denied",
            );
            if (eligibility.includes("unavailable")) {
              throw new Error("Conversation route ownership is temporarily unavailable");
            }
            return eligibility.map((value) => value === "eligible");
          },
          { query: { channel: discoveryChannel }, preserveExisting: Boolean(threads) },
        );
      } finally {
        prepared.dispose();
      }
      for (const identity of discoveredIdentities) {
        discovery.refs.add(identity.conversationRef);
      }
    }
  }
  if (threads && !listing) {
    throw new ConversationInputError(
      "Select a configured and enabled account with a thread directory.",
    );
  }
  const conversations =
    registeredConversations ??
    (await listConversations(
      scope,
      discoveryChannel !== undefined ? { channel: discoveryChannel } : {},
    ));
  const currentConfig = params.readCurrentConfig?.() ?? params.config;
  const normalizedQuery = query?.toLowerCase() ?? "";
  const searchQuery =
    normalizedQuery.startsWith("@") && normalizedQuery.length > 1
      ? normalizedQuery.slice(1).normalize("NFC")
      : normalizedQuery.normalize("NFC");
  const candidates = conversations.filter((entry) => {
    if (threads) {
      return (
        entry.channel === discoveryChannel &&
        entry.accountId === threads.accountId &&
        listing !== undefined &&
        matchesThreadOwner(entry, listing) &&
        Boolean(listing.resolve(entry))
      );
    }
    return (
      !query ||
      discovery.refs.has(entry.conversationRef) ||
      [entry.conversationRef, entry.target, entry.label].some((value) =>
        value?.toLowerCase().normalize("NFC").includes(searchQuery),
      )
    );
  });
  const eligibility = await resolveConversationRouteEligibilitiesForAgent({
    config: currentConfig,
    agentId: params.agentId,
    conversations: candidates,
  });
  if (eligibility.includes("unavailable")) {
    throw new Error("Conversation route ownership is temporarily unavailable");
  }
  const eligible = candidates.filter((_, index) => eligibility[index] === "eligible");
  if (threads && listing) {
    assertScopeCurrent();
    const result = projectThreadPage(eligible, listing, params.limit, threads.pageToken);
    const reportFailure = (message: string, error: unknown) => {
      assertMutationCurrent();
      log.warn(message, {
        channel: discoveryChannel,
        accountId: threads.accountId,
        error: formatErrorMessage(error),
      });
    };
    const visible = new Set(eligible.map((row) => row.conversationRef));
    if (
      listing.onRegistered &&
      discovery.routesComplete &&
      [...discovery.refs].every((ref) => visible.has(ref))
    ) {
      try {
        await listing.onRegistered();
      } catch (error) {
        reportFailure("Failed to save thread directory progress", error);
      }
    }
    if (
      threads.notice === "show" &&
      params.operatorId &&
      directory?.acknowledgeThreadNotice &&
      listing.notice &&
      result.threads
    ) {
      try {
        const notice = await listing.notice({ operatorId: params.operatorId });
        if (notice) {
          result.threads.notice = notice;
        }
      } catch (error) {
        reportFailure("Failed to claim thread directory notice", error);
      }
    }
    assertScopeCurrent();
    return result;
  }
  const selected = eligible.slice(0, params.limit);
  return {
    conversations: selected.map((conversation) => {
      const row: Omit<
        ConversationListResult["conversations"][number],
        "firstSeenAt" | "lastSeenAt"
      > = {
        conversationRef: conversation.conversationRef,
        channel: conversation.channel,
        accountId: conversation.accountId,
        kind: conversation.kind,
        target: conversation.target,
      };
      if (conversation.threadId) {
        row.threadId = conversation.threadId;
      }
      if (conversation.label) {
        row.label = conversation.label;
      }
      return Object.assign(row, {
        firstSeenAt: conversation.firstSeenAt,
        lastSeenAt: conversation.lastSeenAt,
      });
    }),
  };
}
