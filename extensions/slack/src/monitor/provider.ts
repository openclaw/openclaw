import type { RequestListener } from "node:http";
import { type FetchFunction, type WebClientOptions, WebClient } from "@slack/web-api";
import { waitUntilAbort } from "openclaw/plugin-sdk/channel-outbound";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  warn,
  computeBackoff,
  createNonExitingRuntime,
  sleepWithAbort,
  type RuntimeEnv,
} from "openclaw/plugin-sdk/runtime-env";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import {
  asNonArrayRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveSlackAccount } from "../accounts.js";
import { isSlackAnyNativeApprovalClientEnabled } from "../approval-native-gates.js";
import {
  resolveSlackLookupClientOptions,
  resolveSlackMonitorDispatchers,
  resolveSlackWebClientOptions,
} from "../client-options.js";
import { createSlackWebClient } from "../client.js";
import { formatSlackError } from "../errors.js";
import { normalizeSlackWebhookPath, registerSlackHttpHandler } from "../http/index.js";
import { registerSlackInstallationState } from "../installation-identity-state.js";
import { getSlackRuntime } from "../runtime.js";
import { setSlackDefaultSendIdentity } from "../send.js";
import {
  formatSlackBotTokenIdentityWarning,
  resolveSlackAppToken,
  resolveSlackBotToken,
} from "../token.js";
import { registerSlackApprovalRuntimeContext } from "./approval-runtime-context.js";
import { resolveSlackSlashCommandConfig } from "./commands.js";
import { createSlackMonitorContext, type SlackMonitorContext } from "./context.js";
import {
  assertEnterpriseSlackBindingsAreWorkspaceQualified,
  assertEnterpriseSlackPolicyConfig,
  resolveSlackIdentityHealth,
  resolveSlackInstallationIdentity,
  type SlackAuthTestIdentity,
  type SlackInstallationIdentity,
} from "./enterprise-install.js";
import { registerSlackCommonEvents, registerSlackWorkspaceEvents } from "./events.js";
import { createSlackHttpRequestHandler } from "./http-handler.js";
import { createSlackDurableIngress } from "./ingress.js";
import { createSlackMessageHandler } from "./message-handler.js";
import { openSlackPresenceCooldownStore } from "./presence-cooldown-store.js";
import {
  createSlackPresenceMonitor,
  hasSlackPresenceEventsEnabled,
  SLACK_PRESENCE_REQUEST_TIMEOUT_MS,
} from "./presence-monitor.js";
import {
  createSlackBoltApp,
  gracefulStopSlackApp,
  publishSlackConnectedStatus,
  publishSlackBlockedStatus,
  publishSlackDisconnectedStatus,
  resolveSlackBoltInterop,
  startSlackSocketAndWaitForDisconnect,
  type SlackBoltResolvedExports,
} from "./provider-support.js";
import {
  formatSlackSocketModeSharedConnectionWarning,
  isNonRecoverableSlackAuthError,
  registerSlackSocketModeConnectionDiagnostics,
  SLACK_SOCKET_RECONNECT_POLICY,
} from "./reconnect-policy.js";
import { resolveSlackMonitorPolicy } from "./runtime-policy.js";
import { registerSlackMonitorSlashCommands } from "./slash.js";
import {
  attachSlackHistoryDispatch,
  SLACK_HISTORY_MAX_GAP_MS,
  startSlackHistoryRecovery,
} from "./socket-history.js";
import type { MonitorSlackOpts } from "./types.js";

let slackBoltInterop: SlackBoltResolvedExports | undefined;

function withSlackLifecycleSignal(
  fetchImpl: FetchFunction,
  lifecycleSignal: AbortSignal,
): FetchFunction {
  return async (input, init) =>
    await fetchImpl(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, lifecycleSignal]) : lifecycleSignal,
    });
}

async function getSlackBoltInterop(): Promise<SlackBoltResolvedExports> {
  if (!slackBoltInterop) {
    const slackBoltModule = await import("@slack/bolt");
    slackBoltInterop = resolveSlackBoltInterop({
      defaultImport: slackBoltModule.default,
      namespaceImport: slackBoltModule,
    });
  }
  return slackBoltInterop;
}

const loadSlackRelaySource = createLazyRuntimeModule(() => import("./relay-source.js"));

type SlackRuntimeIdentity = {
  botUserId: string;
  botId?: string;
};

function resolveSlackRuntimeIdentity(params: {
  identity: "bot" | "user";
  botUserId?: unknown;
  botId?: unknown;
}): SlackRuntimeIdentity | undefined {
  // User identity has no bot_id; its human id is both the mention target and self-send dedupe
  // source. Bot identity stays bot_id-gated so token mismatches fail closed.
  const botUserId = normalizeOptionalString(params.botUserId);
  const botId = normalizeOptionalString(params.botId);
  if (!botUserId || (params.identity === "bot" && !botId)) {
    return undefined;
  }
  return {
    botUserId,
    ...(botId ? { botId } : {}),
  };
}

function applySlackInstallationIdentity(
  ctx: SlackMonitorContext,
  identity: SlackInstallationIdentity,
) {
  ctx.installationIdentity = identity;
  ctx.teamId = identity.kind === "workspace" ? identity.teamId : "";
  ctx.apiAppId = identity.kind === "degraded" ? "" : (identity.apiAppId ?? "");
}

function adoptSlackIdentity(params: {
  ctx: SlackMonitorContext;
  identity: "bot" | "user";
  installationIdentity: SlackInstallationIdentity;
  botUserId?: unknown;
  botId?: unknown;
}): boolean {
  if (
    params.ctx.identityHealth.lifecycle !== "blocked" ||
    params.installationIdentity.kind === "degraded"
  ) {
    return false;
  }
  const resolved = resolveSlackRuntimeIdentity(params);
  if (!resolved) {
    return false;
  }
  applySlackInstallationIdentity(params.ctx, params.installationIdentity);
  params.ctx.botUserId = resolved.botUserId;
  params.ctx.botId = resolved.botId;
  params.ctx.identityHealth = resolveSlackIdentityHealth({
    installationIdentity: params.installationIdentity,
    botUserId: resolved.botUserId,
  });
  return true;
}

function formatSlackSocketReconnectMessage(params: {
  event: string;
  attempt: number;
  delayMs: number;
  error?: unknown;
}) {
  const suffix = params.error ? ` (${formatSlackError(params.error)})` : "";
  return `slack socket disconnected (${params.event}); reconnecting in ${Math.round(params.delayMs / 1000)}s (attempt ${params.attempt}/∞)${suffix}`;
}

function formatSlackSocketStartRetryMessage(params: {
  attempt: number;
  delayMs: number;
  error: unknown;
  sdkContext?: string;
}) {
  const reason = formatSlackError(
    params.error,
    "Slack Socket Mode start failed without error detail",
  );
  const sdkContext = params.sdkContext?.trim() ? `; last SDK log: ${params.sdkContext.trim()}` : "";
  return `slack socket mode failed to start; retry ${params.attempt}/∞ in ${Math.round(params.delayMs / 1000)}s reason="${reason}${sdkContext}"`;
}

function parseApiAppIdFromAppToken(raw?: string) {
  const token = raw?.trim();
  if (!token) {
    return undefined;
  }
  const match = /^xapp-\d-([a-z0-9]+)-/i.exec(token);
  return match?.[1]?.toUpperCase();
}

function resolveSlackRelayConfig(params: { relay: unknown; accountId: string }): {
  url: string;
  authToken: string;
  gatewayId: string;
} {
  const relay = asNonArrayRecord(params.relay);
  const url = normalizeOptionalString(relay.url);
  const authToken = normalizeResolvedSecretInputString({
    value: relay.authToken,
    path: `channels.slack.accounts.${params.accountId}.relay.authToken`,
  });
  const gatewayId = normalizeOptionalString(relay.gatewayId);
  if (!url || !authToken || !gatewayId) {
    throw new Error(
      `Slack relay mode requires relay.url, relay.authToken, and relay.gatewayId for account "${params.accountId}".`,
    );
  }
  return {
    url,
    authToken,
    gatewayId,
  };
}

export async function monitorSlackProvider(opts: MonitorSlackOpts) {
  const { scheduler } = opts;
  const cfg = opts.config ?? getRuntimeConfig();
  const runtime: RuntimeEnv = opts.runtime ?? createNonExitingRuntime();

  const account = resolveSlackAccount({
    cfg,
    accountId: opts.accountId,
  });

  if (!account.enabled) {
    runtime.log?.(`[${account.accountId}] slack account disabled; monitor startup skipped`);
    await waitUntilAbort(opts.abortSignal);
    return;
  }

  const slackMode = opts.mode ?? account.config.mode ?? "socket";
  const slackWebhookPath = normalizeSlackWebhookPath(account.config.webhookPath);
  const signingSecret =
    slackMode === "http"
      ? normalizeResolvedSecretInputString({
          value: account.config.signingSecret,
          path: `channels.slack.accounts.${account.accountId}.signingSecret`,
        })
      : undefined;
  const botToken = resolveSlackBotToken(opts.botToken ?? account.botToken);
  const userToken = account.userToken;
  const appToken = resolveSlackAppToken(opts.appToken ?? account.appToken);
  const relayConfig =
    slackMode === "relay"
      ? resolveSlackRelayConfig({
          relay: account.config.relay,
          accountId: account.accountId,
        })
      : undefined;
  let token: string;
  if (account.identity === "user") {
    if (!userToken) {
      throw new Error(
        `Slack user token missing for account "${account.accountId}" (set channels.slack.accounts.${account.accountId}.userToken or SLACK_USER_TOKEN for default).`,
      );
    }
    if (slackMode === "socket" && !appToken) {
      throw new Error(
        `Slack app token missing for user-identity socket mode account "${account.accountId}" (set channels.slack.accounts.${account.accountId}.appToken or SLACK_APP_TOKEN for default).`,
      );
    }
    if (slackMode === "http" && !signingSecret) {
      throw new Error(
        `Slack signing secret missing for user-identity HTTP mode account "${account.accountId}" (set channels.slack.signingSecret or channels.slack.accounts.${account.accountId}.signingSecret).`,
      );
    }
    token = userToken;
  } else {
    if (!botToken || (slackMode === "socket" && !appToken)) {
      const missing =
        slackMode === "socket"
          ? `Slack bot + app tokens missing for account "${account.accountId}" (set channels.slack.accounts.${account.accountId}.botToken/appToken or SLACK_BOT_TOKEN/SLACK_APP_TOKEN for default).`
          : `Slack bot token missing for account "${account.accountId}" (set channels.slack.accounts.${account.accountId}.botToken or SLACK_BOT_TOKEN for default).`;
      throw new Error(missing);
    }
    if (slackMode === "http" && !signingSecret) {
      throw new Error(
        `Slack signing secret missing for account "${account.accountId}" (set channels.slack.signingSecret or channels.slack.accounts.${account.accountId}.signingSecret).`,
      );
    }
    token = botToken;
  }

  const slackCfg = account.config;
  const slashCommand = resolveSlackSlashCommandConfig(opts.slashCommand ?? slackCfg.slashCommand);
  const mediaMaxBytes = (opts.mediaMaxMb ?? slackCfg.mediaMaxMb ?? 20) * 1024 * 1024;
  const slackDispatchers = resolveSlackMonitorDispatchers(slackMode);
  const clientOptions = resolveSlackWebClientOptions({}, slackDispatchers.webApi);
  const durableIngress = createSlackDurableIngress({
    accountId: account.accountId,
    ...(runtime.log ? { onLog: runtime.log } : {}),
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
  });
  const monitorContextRef: { current?: SlackMonitorContext } = {};
  const { app, receiver, socketModeLogger, readAuthIdentity } = createSlackBoltApp({
    interop: await getSlackBoltInterop(),
    slackMode,
    token,
    appToken: slackMode === "socket" ? (appToken ?? undefined) : undefined,
    signingSecret: signingSecret ?? undefined,
    slackWebhookPath,
    clientOptions: clientOptions as Record<string, unknown>,
    dispatcher: slackDispatchers.socketMode,
    wrapReceiver: durableIngress.wrapReceiver,
    onContextIdentity: async (identity) => {
      const current = monitorContextRef.current;
      if (!current) {
        return;
      }
      const recovered =
        current.identityHealth.lifecycle === "blocked" ? await recoverSlackIdentity() : false;
      const contextTeamId = normalizeOptionalString(identity.teamId);
      const contextEnterpriseId = normalizeOptionalString(identity.enterpriseId);
      const contextInstallationIdentity =
        identity.isEnterpriseInstall === false && contextTeamId
          ? ({
              kind: "workspace",
              teamId: contextTeamId,
              ...(contextEnterpriseId ? { enterpriseId: contextEnterpriseId } : {}),
            } satisfies SlackInstallationIdentity)
          : undefined;
      const adopted =
        current.identityHealth.lifecycle === "blocked" &&
        contextInstallationIdentity !== undefined &&
        adoptSlackIdentity({
          ctx: current,
          identity: account.identity,
          installationIdentity: contextInstallationIdentity,
          botUserId: identity.botUserId,
          botId: identity.botId,
        });
      if (adopted && contextInstallationIdentity) {
        installationState.update(
          contextInstallationIdentity.kind,
          contextInstallationIdentity.teamId,
        );
        await installSlackRuntimeForIdentity(contextInstallationIdentity);
      }
      if (
        !current.apiAppId &&
        identity.apiAppId &&
        current.installationIdentity.kind !== "degraded"
      ) {
        // HTTP accounts have no app token and auth.test omits app_id for bot tokens,
        // so the first signed event is the earliest trusted source. Recorded once;
        // later mismatches are dropped by shouldDropMismatchedSlackEvent, never re-learned.
        applySlackInstallationIdentity(current, {
          ...current.installationIdentity,
          apiAppId: identity.apiAppId,
        });
        runtime.log?.(
          `[${account.accountId}] slack app id ${identity.apiAppId} learned from signed event`,
        );
      }
      if (recovered || adopted) {
        publishSlackConnectedStatus(opts.setStatus, current.identityHealth);
      }
    },
  });

  const slackHttpHandler =
    slackMode === "http" && receiver
      ? createSlackHttpRequestHandler({
          receiver: receiver as { requestListener: RequestListener },
          accountId: account.accountId,
        })
      : null;
  let unregisterHttpHandler: (() => void) | null = null;
  const unregisterSocketModeConnectionDiagnostics =
    slackMode === "socket"
      ? registerSlackSocketModeConnectionDiagnostics({
          app,
          onSharedConnection: (activeConnections) => {
            runtime.log?.(warn(formatSlackSocketModeSharedConnectionWarning(activeConnections)));
          },
        })
      : () => {};

  let botUserId = "";
  let botId = "";
  const expectedApiAppIdFromAppToken =
    slackMode === "socket" ? parseApiAppIdFromAppToken(appToken) : undefined;
  let authTestError: string | undefined;
  let authIdentityWarning: string | undefined;
  let authTestIdentity: SlackAuthTestIdentity | undefined;
  try {
    const auth = await readAuthIdentity();
    const authUserId = normalizeOptionalString(auth.user_id) ?? "";
    const resolvedIdentity = resolveSlackRuntimeIdentity({
      identity: account.identity,
      botUserId: authUserId,
      botId: (auth as { bot_id?: string }).bot_id,
    });
    botUserId = resolvedIdentity?.botUserId ?? "";
    botId = resolvedIdentity?.botId ?? "";
    authTestIdentity = auth;
    if (account.identity === "bot") {
      authIdentityWarning = formatSlackBotTokenIdentityWarning({
        auth,
        accountId: account.accountId,
      });
    }
    if (!authUserId) {
      authTestError = "auth.test returned no user_id";
    }
  } catch (err) {
    authTestError = err instanceof Error ? err.message : String(err);
  }
  const assertSlackInstallationPolicy = (identity: SlackInstallationIdentity) => {
    if (identity.kind === "degraded") {
      if (slackMode === "relay") {
        throw new Error(
          `Slack relay account "${account.accountId}" requires a successful auth.test before startup`,
        );
      }
      return;
    }
    if (identity.kind !== "enterprise") {
      return;
    }
    if (slackMode === "relay") {
      throw new Error(
        `Slack Enterprise Grid org account "${account.accountId}" requires direct socket or HTTP delivery; relay mode is unsupported`,
      );
    }
    assertEnterpriseSlackPolicyConfig({ config: account.config, accountId: account.accountId });
    assertEnterpriseSlackBindingsAreWorkspaceQualified({ cfg, accountId: account.accountId });
  };
  const installationIdentity = resolveSlackInstallationIdentity({
    auth: authTestError === undefined ? authTestIdentity : undefined,
    transportApiAppId: expectedApiAppIdFromAppToken,
  });
  assertSlackInstallationPolicy(installationIdentity);
  const teamId = installationIdentity.kind === "workspace" ? installationIdentity.teamId : "";
  const apiAppId =
    installationIdentity.kind === "degraded" ? "" : (installationIdentity.apiAppId ?? "");
  if (authTestError !== undefined) {
    const identityFailureDetail =
      account.identity === "user"
        ? "explicit self-mention detection will be disabled while the user identity is unresolved"
        : "explicit bot-mention detection will be disabled while the bot identity is unresolved";
    runtime.log?.(
      warn(
        `[${account.accountId}] slack auth.test failed at boot (${authTestError}); ` +
          `${identityFailureDetail}; ` +
          "required-mention channels will fail closed without another trusted activation signal",
      ),
    );
  }
  if (authIdentityWarning) {
    runtime.log?.(warn(authIdentityWarning));
  }

  const identityHealth = resolveSlackIdentityHealth({
    installationIdentity,
    botUserId,
    authTestError,
    authIdentityWarning,
  });

  if (apiAppId && expectedApiAppIdFromAppToken && apiAppId !== expectedApiAppIdFromAppToken) {
    const identityTokenLabel = account.identity === "user" ? "user token" : "bot token";
    runtime.error?.(
      `slack token mismatch: ${identityTokenLabel} app_id=${apiAppId} but app token looks like app_id=${expectedApiAppIdFromAppToken}`,
    );
  }

  const ctx = createSlackMonitorContext({
    cfg,
    accountId: account.accountId,
    botToken: token,
    lookupToken: account.userToken || botToken,
    app,
    runtime,
    channelRuntime: opts.channelRuntime,
    botUserId,
    botId,
    identityHealth,
    teamId,
    apiAppId,
    installationIdentity,
    ...resolveSlackMonitorPolicy(cfg, account.accountId, runtime),
    slashCommand,
    mediaMaxBytes,
  });
  monitorContextRef.current = ctx;

  // Slack's socket-mode client keeps ping/pong health private and closes on
  // missed pongs. App events are useful status activity, but not transport proof.
  const trackEvent = opts.setStatus
    ? () => {
        opts.setStatus!({ lastEventAt: Date.now(), lastInboundAt: Date.now() });
      }
    : undefined;

  const presenceEventsEnabled = hasSlackPresenceEventsEnabled({
    account: slackCfg.presenceEvents,
    channels: slackCfg.channels,
  });
  let presenceRequestAbort: AbortController | undefined;
  let presenceMonitor: ReturnType<typeof createSlackPresenceMonitor> | undefined;
  let runtimeStarted = false;
  const installSlackPresenceRuntime = (identity: SlackInstallationIdentity) => {
    if (
      !presenceEventsEnabled ||
      presenceMonitor ||
      identity.kind === "degraded" ||
      opts.abortSignal?.aborted
    ) {
      return;
    }
    presenceRequestAbort = new AbortController();
    const options = resolveSlackLookupClientOptions(
      { ...clientOptions, timeout: SLACK_PRESENCE_REQUEST_TIMEOUT_MS },
      slackDispatchers.webApi,
    );
    options.fetch = withSlackLifecycleSignal(
      options.fetch ?? globalThis.fetch,
      presenceRequestAbort.signal,
    );
    const resolveClient = createSlackWorkspaceClientResolver({
      appClient: new WebClient(token, options),
      token,
      clientOptions: options,
      installationIdentity: identity,
    });
    presenceMonitor = createSlackPresenceMonitor({
      scheduler,
      accountId: account.accountId,
      accountConfig: slackCfg.presenceEvents,
      resolveClient: (workspaceTeamId) => resolveClient(workspaceTeamId).users,
      cooldownStore: openSlackPresenceCooldownStore(),
      log: runtime.log,
      error: runtime.error,
    });
    if (runtimeStarted) {
      presenceMonitor.start();
    }
  };
  const handleSlackMessage = createSlackMessageHandler({
    ctx,
    abortSignal: opts.abortSignal,
    trackEvent,
    onPrepared: (prepared) => presenceMonitor?.observe(prepared),
  });
  registerSlackCommonEvents({
    ctx,
    handleSlackMessage,
    trackEvent,
  });
  const recoverHistory =
    slackMode === "socket" &&
    account.identity === "bot" &&
    process.env.OPENCLAW_SLACK_SOCKET_RECOVERY === "1";
  let historyScope: ReturnType<typeof scheduler.scope> | undefined;
  const stopHistory = async () => {
    const scope = historyScope;
    historyScope = undefined;
    await scope?.stop();
  };
  const startHistory = () => {
    if (!recoverHistory || ctx.installationIdentity.kind === "degraded" || historyScope) {
      return;
    }
    // Do not block the live receiver on history or let a rate-limited API call
    // keep writing checkpoints after this particular connection has closed.
    const scope = scheduler.scope();
    historyScope = scope;
    const options = resolveSlackLookupClientOptions(
      {
        ...clientOptions,
        timeout: 10_000,
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
      },
      slackDispatchers.webApi,
    );
    options.fetch = withSlackLifecycleSignal(options.fetch ?? globalThis.fetch, scope.signal);
    startSlackHistoryRecovery({
      scheduler: scope,
      ctx,
      checkpoint: getSlackRuntime().state.openKeyedStore<number>({
        namespace: "socket-history-checkpoints",
        maxEntries: 512,
        defaultTtlMs: SLACK_HISTORY_MAX_GAP_MS,
      }),
      resolveClient: createSlackWorkspaceClientResolver({
        appClient: new WebClient(token, options),
        token,
        clientOptions: options,
        installationIdentity: ctx.installationIdentity,
      }),
      accept: durableIngress.acceptHistoryEvent,
      log: (message) => runtime.log?.(message),
    });
  };
  const commandRegistration = await registerSlackMonitorSlashCommands({ ctx, account, trackEvent });
  const appHomeSlashCommandName =
    commandRegistration.mode === "single" ? commandRegistration.name : undefined;

  let workspaceRuntimePromise: Promise<void> | undefined;
  const installSlackWorkspaceRuntime = async () => {
    if (workspaceRuntimePromise) {
      return await workspaceRuntimePromise;
    }
    workspaceRuntimePromise = (async () => {
      registerSlackWorkspaceEvents({
        ctx,
        appHomeSlashCommandName,
        trackEvent,
      });
      void ctx.readRuntimeContext();
      if (runtimeStarted) {
        presenceMonitor?.start();
      }
    })();
    return await workspaceRuntimePromise;
  };

  let approvalRuntimeInstalled = false;
  function installSlackApprovalRuntime(identity: SlackInstallationIdentity) {
    if (
      approvalRuntimeInstalled ||
      identity.kind === "degraded" ||
      !isSlackAnyNativeApprovalClientEnabled({ cfg, accountId: account.accountId })
    ) {
      return;
    }
    const resolveClient = createSlackWorkspaceClientResolver({
      appClient: app.client,
      token,
      clientOptions,
      installationIdentity: identity,
    });
    registerSlackApprovalRuntimeContext({
      app,
      config: slackCfg.execApprovals ?? {},
      resolveClient,
      identity,
      channelRuntime: opts.channelRuntime,
      accountId: account.accountId,
      abortSignal: opts.abortSignal,
    });
    approvalRuntimeInstalled = true;
  }

  async function installSlackRuntimeForIdentity(identity: SlackInstallationIdentity) {
    if (recoverHistory && identity.kind !== "degraded") {
      attachSlackHistoryDispatch({
        ctx,
        ingress: durableIngress,
        handle: handleSlackMessage,
        resolveClient: createSlackWorkspaceClientResolver({
          appClient: app.client,
          token,
          clientOptions,
          installationIdentity: identity,
        }),
      });
    }
    installSlackApprovalRuntime(identity);
    installSlackPresenceRuntime(identity);
    if (identity.kind === "workspace") {
      await installSlackWorkspaceRuntime();
    }
  }

  let identityRecoveryPromise: Promise<boolean> | undefined;
  async function recoverSlackIdentity() {
    if (ctx.identityHealth.lifecycle !== "blocked") {
      return false;
    }
    if (identityRecoveryPromise) {
      return await identityRecoveryPromise;
    }
    const recovery = (async () => {
      try {
        const auth = await readAuthIdentity(true);
        const recoveredInstallationIdentity = resolveSlackInstallationIdentity({
          auth,
          transportApiAppId: expectedApiAppIdFromAppToken,
        });
        assertSlackInstallationPolicy(recoveredInstallationIdentity);
        const adopted = adoptSlackIdentity({
          ctx,
          identity: account.identity,
          installationIdentity: recoveredInstallationIdentity,
          botUserId: auth.user_id,
          botId: (auth as { bot_id?: string }).bot_id,
        });
        if (!adopted) {
          return false;
        }
        installationState.update(
          recoveredInstallationIdentity.kind,
          recoveredInstallationIdentity.kind === "workspace"
            ? recoveredInstallationIdentity.teamId
            : undefined,
        );
        await installSlackRuntimeForIdentity(recoveredInstallationIdentity);
        return true;
      } catch (err) {
        ctx.identityHealth = {
          lifecycle: "blocked",
          lastError: formatSlackError(err),
        };
        return false;
      }
    })();
    identityRecoveryPromise = recovery;
    try {
      return await recovery;
    } finally {
      if (identityRecoveryPromise === recovery) {
        identityRecoveryPromise = undefined;
      }
    }
  }

  const stopOnAbort = () => {
    if (opts.abortSignal?.aborted && slackMode === "socket") {
      void gracefulStopSlackApp(app);
    }
  };
  opts.abortSignal?.addEventListener("abort", stopOnAbort, { once: true });
  const installationState = registerSlackInstallationState(
    account.accountId,
    installationIdentity.kind,
    installationIdentity.kind === "workspace" ? installationIdentity.teamId : undefined,
  );

  try {
    await installSlackRuntimeForIdentity(installationIdentity);
    durableIngress.start();
    runtimeStarted = true;
    presenceMonitor?.start();
    if (slackMode === "http" && slackHttpHandler) {
      unregisterHttpHandler = registerSlackHttpHandler({
        path: slackWebhookPath,
        handler: slackHttpHandler,
        log: runtime.log,
        accountId: account.accountId,
      });
      publishSlackConnectedStatus(opts.setStatus, ctx.identityHealth);
    }

    if (slackMode === "socket") {
      let reconnectAttempts = 0;
      let hasLoggedSocketConnected = false;
      while (!opts.abortSignal?.aborted) {
        try {
          const disconnect = await startSlackSocketAndWaitForDisconnect({
            app,
            abortSignal: opts.abortSignal,
            onStarted: async () => {
              reconnectAttempts = 0;
              await recoverSlackIdentity();
              publishSlackConnectedStatus(opts.setStatus, ctx.identityHealth);
              try {
                startHistory();
              } catch {
                runtime.error?.(
                  "slack: socket history recovery unavailable; live delivery continues",
                );
              }
              if (!hasLoggedSocketConnected) {
                hasLoggedSocketConnected = true;
                runtime.log?.(
                  ctx.identityHealth.lifecycle === "blocked"
                    ? "slack socket mode connected (degraded identity)"
                    : "slack socket mode connected",
                );
              }
            },
          });
          await stopHistory();
          if (!disconnect) {
            break;
          }
          if (opts.abortSignal?.aborted) {
            break;
          }
          publishSlackDisconnectedStatus(opts.setStatus, disconnect.error);

          // Permanent account and credential failures need operator action.
          if (disconnect.error && isNonRecoverableSlackAuthError(disconnect.error)) {
            publishSlackBlockedStatus(opts.setStatus, disconnect.error);
            runtime.error?.(
              `slack socket mode disconnected due to non-recoverable auth error — skipping channel (${formatSlackError(disconnect.error)})`,
            );
            throw disconnect.error instanceof Error
              ? disconnect.error
              : new Error(formatSlackError(disconnect.error));
          }

          reconnectAttempts += 1;
          const delayMs = computeBackoff(SLACK_SOCKET_RECONNECT_POLICY, reconnectAttempts);
          runtime.log?.(
            warn(
              formatSlackSocketReconnectMessage({
                event: disconnect.event,
                attempt: reconnectAttempts,
                delayMs,
                error: disconnect.error,
              }),
            ),
          );
          await gracefulStopSlackApp(app);
          try {
            await sleepWithAbort(delayMs, opts.abortSignal);
          } catch {
            break;
          }
        } catch (err) {
          await stopHistory();
          if (isNonRecoverableSlackAuthError(err)) {
            publishSlackBlockedStatus(opts.setStatus, err);
            runtime.error?.(
              `slack socket mode failed to start due to non-recoverable auth error — skipping channel (${formatSlackError(err)})`,
            );
            throw err;
          }
          publishSlackDisconnectedStatus(opts.setStatus, err);
          reconnectAttempts += 1;
          const delayMs = computeBackoff(SLACK_SOCKET_RECONNECT_POLICY, reconnectAttempts);
          runtime.error?.(
            formatSlackSocketStartRetryMessage({
              attempt: reconnectAttempts,
              delayMs,
              error: err,
              sdkContext: socketModeLogger.getLastMessage(),
            }),
          );
          try {
            await sleepWithAbort(delayMs, opts.abortSignal);
          } catch {
            break;
          }
          continue;
        }
      }
    } else if (slackMode === "relay" && relayConfig) {
      const relaySource = await loadSlackRelaySource();
      runtime.log?.(
        `slack relay mode connecting to ${relayConfig.url} gateway_id:${relayConfig.gatewayId}`,
      );
      // Keep relay identity on the account default so claimed events retain it after restart.
      durableIngress.attachRelayDispatch(async (message, turnAdoptionLifecycle) => {
        await handleSlackMessage(relaySource.requireSlackMessageEvent(message), {
          source: "message",
          wasMentioned: true,
          awaitDispatch: true,
          turnAdoptionLifecycle,
        });
      });
      await relaySource.monitorSlackRelaySource({
        config: relayConfig,
        acceptRelayEvent: durableIngress.acceptRelayEvent,
        runtime,
        abortSignal: opts.abortSignal,
        identityHealth: ctx.identityHealth,
        setStatus: opts.setStatus,
        setIdentity: (identity) => setSlackDefaultSendIdentity(account.accountId, identity),
      });
    } else {
      runtime.log?.(`slack http mode listening at ${slackWebhookPath}`);
      await waitUntilAbort(opts.abortSignal);
    }
  } finally {
    installationState.release();
    runtimeStarted = false;
    await stopHistory();
    presenceRequestAbort?.abort();
    await presenceMonitor?.stop();
    if (slackMode === "relay") {
      setSlackDefaultSendIdentity(account.accountId, undefined);
    }
    opts.abortSignal?.removeEventListener("abort", stopOnAbort);
    unregisterSocketModeConnectionDiagnostics();
    unregisterHttpHandler?.();
    await durableIngress.stop();
    await gracefulStopSlackApp(app);
    await slackDispatchers.close();
  }
}

function createSlackWorkspaceClientResolver(params: {
  appClient: WebClient;
  token: string;
  clientOptions: WebClientOptions;
  installationIdentity: SlackInstallationIdentity;
}): (teamId?: string) => WebClient {
  if (params.installationIdentity.kind !== "enterprise") {
    return () => params.appClient;
  }
  const clients = new Map<string, WebClient>();
  return (rawTeamId?: string) => {
    const teamId = rawTeamId;
    if (!teamId || !/^T[A-Z0-9]+$/.test(teamId)) {
      throw new Error("Slack Enterprise Grid workspace client requires a valid teamId");
    }
    const cached = clients.get(teamId);
    if (cached) {
      return cached;
    }
    const client = createSlackWebClient(params.token, {
      ...params.clientOptions,
      teamId,
    });
    clients.set(teamId, client);
    return client;
  };
}

/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */
