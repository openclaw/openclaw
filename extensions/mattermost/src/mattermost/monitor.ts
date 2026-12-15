import { fanInChannelIngressLifecycles } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { isLoopbackHost } from "openclaw/plugin-sdk/gateway-runtime";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  normalizeOptionalString,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { getMattermostRuntime } from "../runtime.js";
import {
  createMattermostAccountClient,
  resolveMattermostAccount,
  resolveMattermostReplyToMode,
} from "./accounts.js";
import { fetchMattermostMe, type MattermostUser } from "./client.js";
import {
  computeInteractionCallbackUrl,
  resolveInteractionCallbackPath,
  setInteractionCallbackUrl,
  setInteractionSecret,
} from "./interactions.js";
import { resolveMattermostTrustedChatKind } from "./monitor-auth.js";
import { normalizeMention } from "./monitor-helpers.js";
import {
  createMattermostIngressMonitor,
  type MattermostIngressLifecycle,
  type MattermostIngressPost,
} from "./monitor-ingress.js";
import { registerMattermostInteractions } from "./monitor-interactions.js";
import { createMattermostModelPickerInteractionHandler } from "./monitor-model-picker.js";
import {
  createMattermostPostHandler,
  mattermostHistoryLimit,
  type MattermostHistoryEdit,
} from "./monitor-posts.js";
import { createMattermostReactionHandler } from "./monitor-reactions.js";
import { createMattermostMonitorResources } from "./monitor-resources.js";
import { registerMattermostMonitorSlashCommands } from "./monitor-slash.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import { createMattermostConnectOnce, type MattermostEventPayload } from "./monitor-websocket.js";
import { runWithReconnect } from "./reconnect.js";
import type { ChannelAccountSnapshot, OpenClawConfig, RuntimeEnv } from "./runtime-api.js";
import {
  createChannelPairingController,
  resolveAllowlistProviderRuntimeGroupPolicy,
  resolveChannelMediaMaxBytes,
  resolveDefaultGroupPolicy,
  warnMissingProviderGroupPolicyFallbackOnce,
} from "./runtime-api.js";
import { cleanupSlashCommands } from "./slash-commands.js";
import { deactivateSlashCommands, getSlashCommandState } from "./slash-state.js";

type MonitorMattermostOpts = {
  botToken?: string;
  baseUrl?: string;
  accountId?: string;
  config?: OpenClawConfig;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  statusSink?: (patch: Partial<ChannelAccountSnapshot>) => void;
};

function publishMattermostRecoveringStatus(
  statusSink: MonitorMattermostOpts["statusSink"],
  error: unknown,
): void {
  statusSink?.({
    lastError: String(error),
    connected: false,
    lifecycle: "recovering",
  });
}

export async function monitorMattermostProvider(opts: MonitorMattermostOpts = {}): Promise<void> {
  const core = getMattermostRuntime();
  const runtime =
    opts.runtime ??
    ({
      log: console.log,
      error: console.error,
      exit: (code: number): never => {
        throw new Error(`exit ${code}`);
      },
    } satisfies RuntimeEnv);
  const cfg = (opts.config ?? core.config.current()) as OpenClawConfig;
  const readConfig = createRuntimeConfigReader(cfg);
  const resolveDebounceMs = () =>
    core.channel.debounce.resolveInboundDebounceMs({
      cfg: readConfig(),
      channel: "mattermost",
    });
  const account = resolveMattermostAccount({ cfg, accountId: opts.accountId });
  const pairing = createChannelPairingController({
    core,
    channel: "mattermost",
    accountId: account.accountId,
  });
  const { client, baseUrl, botToken } = createMattermostAccountClient(account, opts);

  let botUser!: MattermostUser;
  await runWithReconnect(
    async () => {
      botUser = await fetchMattermostMe(client);
    },
    {
      abortSignal: opts.abortSignal,
      reconnectAfterClose: false,
      onError: (err) => {
        runtime.error?.(`mattermost: API auth failed: ${String(err)}`);
        publishMattermostRecoveringStatus(opts.statusSink, err);
      },
      onReconnect: (delayMs) => {
        runtime.log?.(`mattermost: API not accessible, retrying in ${Math.round(delayMs / 1000)}s`);
      },
    },
  );
  if (opts.abortSignal?.aborted) {
    return;
  }
  const botUserId = botUser.id;
  const botUsername = normalizeOptionalString(botUser.username);
  runtime.log?.(`mattermost connected as ${botUsername ? `@${botUsername}` : botUserId}`);

  setInteractionSecret(account.accountId, botToken);
  const interactionPath = resolveInteractionCallbackPath(account.accountId);
  const callbackUrl = computeInteractionCallbackUrl(account.accountId, {
    gateway: cfg.gateway,
    interactions: account.config.interactions,
  });
  setInteractionCallbackUrl(account.accountId, callbackUrl);
  const allowedInteractionSourceIps = normalizeTrimmedStringList(
    account.config.interactions?.allowedSourceIps,
  );
  try {
    const mmHost = new URL(baseUrl).hostname;
    const callbackHost = new URL(callbackUrl).hostname;
    if (isLoopbackHost(callbackHost) && !isLoopbackHost(mmHost)) {
      runtime.error?.(
        `mattermost: interactions callbackUrl resolved to ${callbackUrl} (loopback) while baseUrl is ${baseUrl}. This MAY be unreachable depending on your deployment. If button clicks don't work, set channels.mattermost.interactions.callbackBaseUrl to a URL reachable from the Mattermost server (e.g. your public reverse proxy URL).`,
      );
    }
    if (!isLoopbackHost(callbackHost) && allowedInteractionSourceIps.length === 0) {
      runtime.error?.(
        `mattermost: interactions callbackUrl resolved to ${callbackUrl} without channels.mattermost.interactions.allowedSourceIps. For safety, non-loopback callback sources will be rejected until you allowlist the Mattermost server or trusted ingress IPs.`,
      );
    }
  } catch {}

  const logger = core.logging.getChildLogger({ module: "mattermost" });
  const logVerboseMessage = (message: string) => {
    if (core.logging.shouldLogVerbose()) {
      logger.debug?.(message);
    }
  };
  const mediaMaxBytes =
    resolveChannelMediaMaxBytes({
      cfg,
      resolveChannelLimitMb: () => account.config.mediaMaxMb,
      accountId: account.accountId,
    }) ?? 8 * 1024 * 1024;
  const { groupPolicy, providerMissingFallbackApplied } =
    resolveAllowlistProviderRuntimeGroupPolicy({
      providerConfigPresent: cfg.channels?.mattermost !== undefined,
      groupPolicy: account.config.groupPolicy,
      defaultGroupPolicy: resolveDefaultGroupPolicy(cfg),
    });
  warnMissingProviderGroupPolicyFallbackOnce({
    providerMissingFallbackApplied,
    providerKey: "mattermost",
    accountId: account.accountId,
    log: logVerboseMessage,
  });
  const resources = createMattermostMonitorResources({
    accountId: account.accountId,
    callbackUrl,
    client,
    logger: { debug: (message) => logger.debug?.(String(message)) },
    mediaMaxBytes,
    saveRemoteMedia: (params) => core.channel.media.saveRemoteMedia(params),
    mediaKindFromMime: (contentType) => core.media.mediaKindFromMime(contentType),
  });
  const monitor: MattermostMonitorContext = {
    core,
    runtime,
    cfg,
    account,
    client,
    pairing,
    botUserId,
    botUsername,
    groupPolicy,
    resources,
    logDebugMessage: (message) => logger.debug?.(message),
    logVerboseMessage,
    statusSink: opts.statusSink,
  };
  const unregisterInteractions = registerMattermostInteractions({
    monitor,
    interactionPath,
    allowedSourceIps:
      allowedInteractionSourceIps.length > 0 ? allowedInteractionSourceIps : ["127.0.0.1", "::1"],
    handleModelPickerInteraction: createMattermostModelPickerInteractionHandler(monitor),
  });
  try {
    await registerMattermostMonitorSlashCommands({
      client,
      cfg,
      runtime,
      account,
      baseUrl,
      botUserId,
    });
  } catch (error) {
    unregisterInteractions();
    throw error;
  }
  const slashEnabled = getSlashCommandState(account.accountId) != null;
  const handleReactionEvent = createMattermostReactionHandler(monitor);

  type DebounceEntry = {
    post: MattermostIngressPost;
    payload: MattermostEventPayload;
    turnAdoptionLifecycle: MattermostIngressLifecycle;
    separateRoot?: boolean;
    admission?: Promise<void>;
    failure?: Error;
    historyEdits?: Array<{ edit: MattermostHistoryEdit; lifecycle?: MattermostIngressLifecycle }>;
  };
  const separateRoots =
    mattermostHistoryLimit(monitor) > 0 &&
    (resolveMattermostReplyToMode(account, "channel") !== "off" ||
      resolveMattermostReplyToMode(account, "group") !== "off");
  const pendingPosts = new Set<DebounceEntry>();
  const cancellationSettlements: Promise<void>[] = [];
  const shutdown = new AbortController();
  const buildDebounceKey = (entry: Pick<DebounceEntry, "post" | "payload">) => {
    const channelId =
      entry.post.channel_id ??
      entry.payload.data?.channel_id ??
      entry.payload.broadcast?.channel_id;
    return channelId && entry.post.user_id ? `mattermost:${account.accountId}:${channelId}` : null;
  };
  const handlePost = createMattermostPostHandler(monitor, (post, lifecycle) => {
    const entry = Array.from(pendingPosts).find(
      (item) =>
        item.post.id === post.id &&
        item.post.user_id === post.user_id &&
        normalizeOptionalString(item.post.root_id) === normalizeOptionalString(post.root_id),
    );
    if (!entry || entry.payload.data?.channel_type?.trim().toUpperCase() === "D") {
      return undefined;
    }
    return async (edit) => {
      if (buildDebounceKey(entry) !== `mattermost:${account.accountId}:${edit.scope}`) {
        return false;
      }
      if (entry.admission) {
        await entry.admission;
        if (entry.failure) {
          throw entry.failure;
        }
        return false;
      }
      (entry.historyEdits ??= []).push({ edit, lifecycle });
      return true;
    };
  });
  const lifecycles = (entries: DebounceEntry[]) =>
    fanInChannelIngressLifecycles(
      entries.flatMap((entry) => [
        entry.turnAdoptionLifecycle,
        ...(entry.historyEdits?.map((edit) => edit.lifecycle) ?? []),
      ]),
    );
  const debouncer = core.channel.debounce.createInboundDebouncer<DebounceEntry>({
    debounceMs: resolveDebounceMs(),
    resolveDebounceMs,
    buildKey: buildDebounceKey,
    canAppend: (entry, pending) => {
      const last = pending.at(-1);
      return (
        last?.post.user_id === entry.post.user_id &&
        !entry.separateRoot &&
        normalizeOptionalString(last.post.root_id) === normalizeOptionalString(entry.post.root_id)
      );
    },
    serializeImmediate: true,
    shouldDebounce: (entry) => {
      if (normalizeOptionalString(entry.post.type) !== undefined || entry.post.file_ids?.length) {
        return false;
      }
      const text = normalizeOptionalString(entry.post.message) ?? "";
      return (
        Boolean(text) &&
        !core.channel.commands.isControlCommandMessage(normalizeMention(text, botUsername), cfg)
      );
    },
    onFlush: (entries, createFlush) => {
      const last = entries.at(-1);
      const { lifecycle, settle, cancel } = lifecycles(entries);
      const flush = createFlush({
        lifecycle: {
          ...lifecycle,
          onFailed: async (error) => {
            const failure = toErrorObject(error, "Mattermost inbound dispatch failed");
            for (const entry of entries) {
              entry.failure = failure;
            }
            await lifecycle?.onFailed?.(failure);
          },
        },
        dispatch: async (admissionLifecycle) => {
          if (shutdown.signal.aborted || admissionLifecycle.abortSignal.aborted) {
            await cancel();
            return;
          }
          if (!last) {
            return;
          }
          const historyEdits = entries.flatMap(
            (entry) => entry.historyEdits?.map(({ edit }) => edit) ?? [],
          );
          const posts = entries.length > 1 ? entries.map((entry) => entry.post) : undefined;
          const post = posts
            ? {
                ...last.post,
                message: posts
                  .map((item) => item.message?.trim())
                  .filter(Boolean)
                  .join("\n"),
                file_ids: [],
              }
            : last.post;
          await handlePost(post, last.payload, admissionLifecycle, {
            posts,
            edits: historyEdits,
          });
          if (shutdown.signal.aborted || admissionLifecycle.abortSignal.aborted) {
            await cancel();
          } else {
            await settle();
          }
        },
      });
      for (const entry of entries) {
        entry.admission = flush.admission;
      }
      const forget = () => {
        for (const entry of entries) {
          pendingPosts.delete(entry);
        }
      };
      void flush.admission.then(forget, forget);
      return flush;
    },
    onError: (err) => {
      runtime.error?.(`mattermost debounce flush failed: ${String(err)}`);
    },
    onCancel: (entries) => {
      for (const entry of entries) {
        pendingPosts.delete(entry);
      }
      const settlement = lifecycles(entries).cancel();
      cancellationSettlements.push(settlement);
      void settlement.catch((error: unknown) => {
        runtime.error?.(`mattermost ingress cancellation failed: ${String(error)}`);
      });
    },
  });
  const ingress = createMattermostIngressMonitor({
    accountId: account.accountId,
    runtime,
    abortSignal: opts.abortSignal,
    dispatch: async (post, payload, turnAdoptionLifecycle) => {
      if (shutdown.signal.aborted || turnAdoptionLifecycle.abortSignal.aborted) {
        await fanInChannelIngressLifecycles([turnAdoptionLifecycle]).cancel();
        return { kind: "deferred" } as const;
      }
      const entry: DebounceEntry = { post, payload, turnAdoptionLifecycle };
      if (payload.event === "post_edited") {
        return await handlePost(post, payload, turnAdoptionLifecycle);
      }
      if (
        separateRoots &&
        !normalizeOptionalString(post.root_id) &&
        debouncer.shouldBuffer(entry)
      ) {
        const key = buildDebounceKey(entry);
        if (
          Array.from(pendingPosts).some(
            (item) =>
              !item.admission &&
              item.post.user_id === post.user_id &&
              buildDebounceKey(item) === key,
          )
        ) {
          const channelId =
            post.channel_id ?? payload.data?.channel_id ?? payload.broadcast?.channel_id;
          const channelType =
            normalizeOptionalString(payload.data?.channel_type) ??
            (channelId &&
              (await resources.resolveChannelInfo(channelId, { retryTransientErrors: true }))
                ?.type);
          const kind = resolveMattermostTrustedChatKind({ channelType });
          entry.separateRoot =
            kind !== "direct" && resolveMattermostReplyToMode(account, kind) !== "off";
        }
      }
      pendingPosts.add(entry);
      try {
        await debouncer.enqueue(entry);
      } catch (error) {
        pendingPosts.delete(entry);
        throw error;
      }
      return { kind: "deferred" } as const;
    },
  });
  let sequence = 1;
  const connectOnce = createMattermostConnectOnce({
    wsUrl: `${baseUrl.replace(/^http/i, "ws")}/api/v4/websocket`,
    botToken,
    abortSignal: opts.abortSignal,
    statusSink: opts.statusSink,
    runtime,
    nextSeq: () => sequence++,
    getBotUpdateAt: async () => (await fetchMattermostMe(client)).update_at ?? 0,
    onPosted: ingress.receive,
    onReaction: handleReactionEvent,
  });

  let slashShutdownCleanup: Promise<void> | null = null;
  if (slashEnabled) {
    const runAbortCleanup = () => {
      if (slashShutdownCleanup) {
        return;
      }
      const commands = getSlashCommandState(account.accountId)?.registeredCommands ?? [];
      deactivateSlashCommands(account.accountId);
      slashShutdownCleanup = cleanupSlashCommands({
        client,
        commands,
        log: (message) => runtime.log?.(message),
      }).catch((err: unknown) => {
        runtime.error?.(`mattermost: slash cleanup failed: ${String(err)}`);
      });
    };
    if (opts.abortSignal?.aborted) {
      runAbortCleanup();
    } else {
      opts.abortSignal?.addEventListener("abort", runAbortCleanup, { once: true });
    }
  }

  let connectionFailure: { error: unknown } | undefined;
  let shutdownFailures: unknown[] = [];
  try {
    await runWithReconnect(connectOnce, {
      abortSignal: opts.abortSignal,
      onError: (err) => {
        runtime.error?.(`mattermost connection failed: ${String(err)}`);
        publishMattermostRecoveringStatus(opts.statusSink, err);
      },
      onReconnect: (delayMs) => {
        runtime.log?.(`mattermost reconnecting in ${Math.round(delayMs / 1000)}s`);
      },
    });
  } catch (error) {
    connectionFailure = { error };
  } finally {
    shutdown.abort();
    const pendingKeys = new Set([...pendingPosts].map(buildDebounceKey));
    for (const key of pendingKeys) {
      if (key) {
        debouncer.cancelKey(key);
      }
    }
    try {
      const stopped = await Promise.allSettled([ingress.stop(), debouncer.drain()]);
      const cancelled = await Promise.allSettled(cancellationSettlements);
      shutdownFailures = [...stopped, ...cancelled].flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
    } finally {
      unregisterInteractions();
    }
  }
  await Promise.resolve(slashShutdownCleanup);
  if (shutdownFailures.length > 0) {
    throw new AggregateError(shutdownFailures, "Mattermost monitor shutdown failed.", {
      cause: connectionFailure?.error,
    });
  }
  if (connectionFailure) {
    throw connectionFailure.error;
  }
}
