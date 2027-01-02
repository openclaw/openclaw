import type { WAMessageKey } from "baileys";
import { CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY } from "openclaw/plugin-sdk/approval-handler-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import { shouldDebounceTextInbound } from "openclaw/plugin-sdk/channel-inbound";
import { registerChannelRuntimeContext } from "openclaw/plugin-sdk/channel-runtime-context";
import { formatCliCommand } from "openclaw/plugin-sdk/cli-runtime";
import { drainPendingDeliveries } from "openclaw/plugin-sdk/delivery-queue-runtime";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import {
  registerUnhandledRejectionHandler,
  getChildLogger,
  defaultRuntime,
  formatDurationPrecise,
  warn,
  type RuntimeEnv,
} from "openclaw/plugin-sdk/runtime-env";
import { shellEscape } from "openclaw/plugin-sdk/string-normalization-runtime";
import { enqueueSystemEvent } from "openclaw/plugin-sdk/system-event-runtime";
import { resolveWhatsAppMediaMaxBytes } from "../accounts.js";
import { WHATSAPP_AUTH_UNSTABLE_CODE, WhatsAppAuthUnstableError } from "../auth-store.js";
import {
  WhatsAppConnectionController,
  WHATSAPP_WATCHDOG_TIMEOUT_ERROR,
  type ManagedWhatsAppListener,
} from "../connection-controller.js";
import { resolveWhatsAppInboundPolicy } from "../inbound-policy.js";
import {
  readWhatsAppBaileysCacheEntry,
  type WhatsAppBaileysGroupMetadataCache,
  type WhatsAppBaileysMessageCache,
} from "../inbound/baileys-cache.js";
import type { WhatsAppGroupMetadataCache } from "../inbound/group-metadata-cache.js";
import { WHATSAPP_APPEND_REPLY_MAX_AGE_MS } from "../inbound/message-delivery.js";
import { attachWebInboxToSocket } from "../inbound/monitor.js";
import type { WebInboundCallbackMessage } from "../inbound/types.js";
import {
  newConnectionId,
  resolveHeartbeatSeconds,
  resolveReconnectPolicy,
  sleepWithAbort,
} from "../reconnect.js";
import { isWhatsApp5xx, setupFailureDetail } from "../session-errors.js";
import { formatError, getWebAuthAgeMs, readWebSelfId } from "../session.js";
import { resolveWhatsAppSocketTiming } from "../socket-timing.js";
import { getRuntimeConfig } from "./config.runtime.js";
import { whatsappHeartbeatLog, whatsappLog } from "./loggers.js";
import { createWebChannelStatusController } from "./monitor-state.js";
import { resolveWebMonitorConfigSnapshot } from "./monitor/config.js";
import type { GroupHistoryEntry } from "./monitor/inbound-context.js";
import { createWebOnMessageHandler } from "./monitor/on-message.js";
import type { WebMonitorTuning } from "./types.js";
import { isLikelyWhatsAppCryptoError } from "./util.js";

function isNonRetryableWebCloseStatus(statusCode: unknown): boolean {
  return statusCode === 440;
}

type ReplyResolver = typeof import("./reply-resolver.runtime.js").getReplyFromConfig;
function isNoListenerReconnectError(lastError?: string): boolean {
  return typeof lastError === "string" && /No active WhatsApp Web listener/i.test(lastError);
}

function normalizeReconnectAccountId(accountId?: string | null): string {
  return (accountId ?? "").trim() || "default";
}

function isRetryableAuthUnstableError(error: unknown): error is WhatsAppAuthUnstableError {
  return (
    error instanceof WhatsAppAuthUnstableError ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === WHATSAPP_AUTH_UNSTABLE_CODE)
  );
}

const DEFAULT_TRANSPORT_TIMEOUT_MS = 5 * 60 * 1000;

export async function monitorWebChannel(
  verbose: boolean,
  listenerFactory: typeof attachWebInboxToSocket | undefined = attachWebInboxToSocket,
  keepAlive = true,
  replyResolver?: ReplyResolver,
  runtime: RuntimeEnv = defaultRuntime,
  abortSignal?: AbortSignal,
  tuning: WebMonitorTuning = {},
) {
  const activeReplyResolver =
    replyResolver ?? (await import("./reply-resolver.runtime.js")).getReplyFromConfig;
  const runId = newConnectionId();
  const replyLogger = getChildLogger({ module: "web-auto-reply", runId });
  const baseCfg = getRuntimeConfig();
  const { cfg, account } = resolveWebMonitorConfigSnapshot({
    cfg: baseCfg,
    accountId: tuning.accountId,
  });
  const accountLabel = `[${account.accountId}]`;
  const selector = /^[a-z0-9_][a-z0-9_.-]*$/i.test(account.accountId)
    ? `--account ${account.accountId}`
    : `--account=${shellEscape(account.accountId)}`;
  const accountCommand = (action: "login" | "logout") =>
    formatCliCommand(`openclaw channels ${action} --channel whatsapp ${selector}`);
  const logAccountError = (message: string) => runtime.error(`${accountLabel} ${message}`);
  const heartbeatLogger = getChildLogger({
    module: "web-heartbeat",
    runId,
    accountId: account.accountId,
  });
  const reconnectLogger = getChildLogger({ module: "web-reconnect", runId });
  const loadCurrentMonitorConfig = () =>
    resolveWebMonitorConfigSnapshot({
      cfg: getRuntimeConfig(),
      accountId: account.accountId,
    }).cfg;

  const maxMediaBytes = resolveWhatsAppMediaMaxBytes(account);
  const heartbeatSeconds = resolveHeartbeatSeconds(tuning.heartbeatSeconds);
  const reconnectPolicy = resolveReconnectPolicy(tuning.reconnect);
  const socketTiming = resolveWhatsAppSocketTiming(tuning.socketTiming);
  const groupHistoryLimit = resolvePromptHistoryLimit(
    account.historyLimit ??
      cfg.channels?.whatsapp?.historyLimit ??
      cfg.messages?.groupChat?.historyLimit,
  );
  const groupHistories = new Map<string, GroupHistoryEntry[]>();
  const groupMemberNames = new Map<string, Map<string, string>>();
  const groupMetadataCache: WhatsAppGroupMetadataCache = new Map();
  const recentMessageKeys: WhatsAppBaileysMessageCache = new Map();
  const baileysGroupMetaCache: WhatsAppBaileysGroupMetadataCache = new Map();

  const sleep =
    tuning.sleep ??
    ((ms: number, signal?: AbortSignal) => sleepWithAbort(ms, signal ?? abortSignal));
  const stopRequested = () => abortSignal?.aborted === true;

  const currentMaxListeners = process.getMaxListeners?.() ?? 10;
  if (process.setMaxListeners && currentMaxListeners < 50) {
    process.setMaxListeners(50);
  }

  let sigintStop = false;
  const handleSigint = () => {
    sigintStop = true;
  };
  process.once("SIGINT", handleSigint);

  const transportTimeoutMs = tuning.transportTimeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;
  const messageTimeoutMs = tuning.messageTimeoutMs ?? 30 * 60 * 1000;
  const appendReplyMaxAgeMs = Math.min(
    Math.max(messageTimeoutMs, 60_000),
    WHATSAPP_APPEND_REPLY_MAX_AGE_MS,
  );
  const watchdogCheckMs = tuning.watchdogCheckMs ?? 60 * 1000;
  const controller = new WhatsAppConnectionController({
    accountId: account.accountId,
    authDir: account.authDir,
    verbose,
    keepAlive,
    heartbeatSeconds,
    transportTimeoutMs,
    messageTimeoutMs,
    watchdogCheckMs,
    reconnectPolicy,
    socketTiming,
    abortSignal,
    sleep,
    isNonRetryableStatus: isNonRetryableWebCloseStatus,
  });
  const statusController = createWebChannelStatusController(tuning.statusSink);
  statusController.emit();

  try {
    while (true) {
      if (stopRequested()) {
        break;
      }

      const connectionId = newConnectionId();
      const shouldDebounce = (msg: WebInboundCallbackMessage) => {
        const text = msg.payload.commandBody ?? msg.payload.body;
        const hasMedia = Boolean(msg.payload.media?.path || msg.payload.media?.type);
        const allowDebounce = !(msg.payload.location || msg.quote?.id || msg.quote?.body);
        return msg.forwarded
          ? allowDebounce && !hasMedia && Boolean(text.trim())
          : shouldDebounceTextInbound({ text, cfg, hasMedia, allowDebounce });
      };

      let connection;
      try {
        connection = await controller.openConnection({
          connectionId,
          getMessage: async (key: WAMessageKey) =>
            key.id && key.remoteJid
              ? readWhatsAppBaileysCacheEntry(recentMessageKeys, `${key.remoteJid}:${key.id}`)
              : undefined,
          cachedGroupMetadata: async (jid: string) => {
            const meta = readWhatsAppBaileysCacheEntry(baileysGroupMetaCache, jid);
            return meta?.participants?.length ? meta : undefined;
          },
          createListener: async ({ sock, connection: connectionLocal }) => {
            // SAFETY: Gateway startup supplies the full plugin channel runtime; the surface type is the minimal external view.
            const pluginChannelRuntime = tuning.channelRuntime as PluginRuntime["channel"];
            const onMessage = createWebOnMessageHandler({
              cfg,
              loadConfig: loadCurrentMonitorConfig,
              verbose,
              connectionId,
              maxMediaBytes,
              groupHistoryLimit,
              groupHistories,
              groupMemberNames,
              backgroundTasks: connectionLocal.backgroundTasks,
              replyResolver: activeReplyResolver,
              replyLogger,
              buildContext: pluginChannelRuntime.inbound.buildContext,
              dispatchReplyFromConfig: pluginChannelRuntime?.reply?.dispatchReplyFromConfig,
              onDirectDispatch: () => statusController.noteDirectDispatch(),
            });
            return (await (listenerFactory ?? attachWebInboxToSocket)({
              cfg,
              loadConfig: loadCurrentMonitorConfig,
              verbose,
              accountId: account.accountId,
              authDir: account.authDir,
              mediaMaxMb: account.mediaMaxMb,
              selfChatMode: account.selfChatMode,
              sendReadReceipts: account.sendReadReceipts,
              socketTiming,
              debounceMs: tuning.debounceMs,
              appendReplyMaxAgeMs,
              shouldDebounce,
              socketRef: controller.socketRef,
              shouldRetryDisconnect: () => !sigintStop && controller.shouldRetryDisconnect(),
              disconnectRetryPolicy: reconnectPolicy,
              disconnectRetryAbortSignal: controller.getDisconnectRetryAbortSignal(),
              groupMetadataCache,
              recentMessageKeys,
              baileysGroupMetaCache,
              receiveGroupRevokes: true,
              onMessage: async (msg: WebInboundCallbackMessage) => {
                const inboundAt = Date.now();
                controller.noteInbound(inboundAt);
                statusController.noteInbound(inboundAt);
                await onMessage(msg);
              },
              onPendingWorkChanged: (pendingWorkCount, at) => {
                statusController.noteBusy(pendingWorkCount > 0, at);
              },
              sock,
            })) as ManagedWhatsAppListener;
          },
          onHeartbeat: (snapshot) => {
            const authAgeMs = getWebAuthAgeMs(account.authDir);
            const minutesSinceLastMessage = snapshot.lastInboundAt
              ? Math.floor((Date.now() - snapshot.lastInboundAt) / 60000)
              : null;

            const logData = {
              accountId: account.accountId,
              connectionId: snapshot.connectionId,
              reconnectAttempts: snapshot.reconnectAttempts,
              messagesHandled: snapshot.handledMessages,
              lastInboundAt: snapshot.lastInboundAt,
              lastTransportActivityAt: snapshot.lastTransportActivityAt,
              authAgeMs,
              uptimeMs: snapshot.uptimeMs,
              ...(minutesSinceLastMessage !== null && minutesSinceLastMessage > 30
                ? { minutesSinceLastMessage }
                : {}),
            };
            statusController.noteTransportActivity(snapshot.lastTransportActivityAt, authAgeMs);

            if (Date.now() - snapshot.lastTransportActivityAt > transportTimeoutMs) {
              heartbeatLogger.warn(logData, "web gateway heartbeat - transport inactive");
            } else {
              heartbeatLogger.info(logData, "web gateway heartbeat");
            }
          },
          onWatchdogTimeout: (snapshot) => {
            const now = Date.now();
            const transportSilentMs = now - snapshot.lastTransportActivityAt;
            const appBaselineAt = snapshot.lastInboundAt ?? snapshot.startedAt;
            const minutesSinceTransportActivity = Math.floor(transportSilentMs / 60000);
            const minutesSinceAppActivity = Math.floor((now - appBaselineAt) / 60000);
            const watchdogReason =
              transportSilentMs > transportTimeoutMs ? "transport-inactive" : "app-silent";
            statusController.noteWatchdogStale();
            heartbeatLogger.warn(
              {
                accountId: account.accountId,
                connectionId: snapshot.connectionId,
                watchdogReason,
                minutesSinceTransportActivity,
                minutesSinceAppActivity,
                lastInboundAt: snapshot.lastInboundAt ? new Date(snapshot.lastInboundAt) : null,
                lastTransportActivityAt: new Date(snapshot.lastTransportActivityAt),
                messagesHandled: snapshot.handledMessages,
              },
              "WhatsApp watchdog timeout detected - forcing reconnect",
            );
            whatsappHeartbeatLog.warn(
              `${accountLabel} WhatsApp watchdog timeout (${watchdogReason}) - restarting connection`,
            );
          },
        });
      } catch (error) {
        const setupDecision = controller.resolveSetupErrorDecision(error);
        if (setupDecision === "aborted") {
          await controller.shutdown();
          break;
        }
        const authError = !setupDecision && isRetryableAuthUnstableError(error) ? error : undefined;
        if (!setupDecision && !authError) {
          throw error;
        }
        const decision = setupDecision ?? controller.consumeReconnectAttempt();
        const normalized = setupDecision?.normalized;
        const setup5xx = isWhatsApp5xx(normalized?.statusCode);
        const detail = setup5xx ? setupFailureDetail(error) : undefined;
        const setupStatus = `status ${normalized?.statusLabel}${detail ? `: ${detail}` : ""}`;
        statusController.noteReconnectAttempts(decision.reconnectAttempts);
        statusController.noteClose({
          ...(normalized ? { statusCode: normalized.statusCode } : {}),
          error: detail ?? (setupDecision ? formatError(error) : authError?.message),
          reconnectAttempts: decision.reconnectAttempts,
          healthState: decision.healthState,
        });
        const logData = {
          accountId: account.accountId,
          connectionId,
          ...(normalized ? { status: normalized.statusLabel } : {}),
          ...(detail ? { error: detail } : {}),
          reconnectAttempts: decision.reconnectAttempts,
        };
        if (decision.action === "stop") {
          if (decision.healthState === "stopped") {
            reconnectLogger.warn(
              { ...logData, maxAttempts: reconnectPolicy.maxAttempts },
              normalized
                ? "web reconnect: setup status error; max attempts reached"
                : "web reconnect: auth state stayed unstable; max attempts reached",
            );
          } else {
            reconnectLogger.warn(
              logData,
              "web reconnect: non-retryable setup status; stopping monitor",
            );
          }
          if (!normalized) {
            logAccountError(
              `WhatsApp auth state is still stabilizing after ${decision.reconnectAttempts}/${reconnectPolicy.maxAttempts} attempts. Stopping web monitoring.`,
            );
          } else if (decision.healthState === "logged-out") {
            logAccountError(
              `WhatsApp session logged out during setup. Run \`${accountCommand("login")}\` to relink.`,
            );
          } else if (decision.healthState === "conflict") {
            logAccountError(
              `WhatsApp Web connection closed during setup (status ${normalized.statusLabel}: session conflict). Resolve conflicting WhatsApp Web sessions, then restart the channel. To force a fresh QR, run \`${accountCommand("logout")}\` before \`${accountCommand("login")}\`. Stopping web monitoring.`,
            );
          } else {
            logAccountError(
              `WhatsApp Web connection closed during setup (${setupStatus}) after ${decision.reconnectAttempts}/${reconnectPolicy.maxAttempts} attempts. ` +
                (setup5xx
                  ? "Restart the channel and check the disconnect reason if it fails again."
                  : `Relink with \`${accountCommand("login")}\` if the issue persists.`),
            );
          }
          await controller.shutdown();
          break;
        }
        reconnectLogger.info(
          { ...logData, delayMs: decision.delayMs },
          normalized
            ? "web reconnect: setup status error; retrying"
            : "web reconnect: auth state still stabilizing during inbox attach; retrying",
        );
        logAccountError(
          normalized
            ? `WhatsApp Web connection closed during setup (${setupStatus}). Retry ${decision.reconnectAttempts}/${reconnectPolicy.maxAttempts || "∞"} in ${formatDurationPrecise(decision.delayMs ?? 0)}.`
            : `WhatsApp auth state is still stabilizing. Retry ${decision.reconnectAttempts}/${reconnectPolicy.maxAttempts || "∞"} for inbox attach in ${formatDurationPrecise(decision.delayMs ?? 0)}.`,
        );
        try {
          await controller.waitBeforeRetry(decision.delayMs ?? 0);
        } catch {
          break;
        }
        continue;
      }

      statusController.noteConnected();
      const approvalContextLease = registerChannelRuntimeContext({
        channelRuntime: tuning.channelRuntime,
        channelId: "whatsapp",
        accountId: account.accountId,
        capability: CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY,
        context: { accountId: account.accountId },
        abortSignal,
      });
      controller.setUnhandledRejectionCleanup(
        registerUnhandledRejectionHandler((reason) => {
          if (!isLikelyWhatsAppCryptoError(reason)) {
            return false;
          }
          const errorStr = formatError(reason);
          reconnectLogger.warn(
            {
              reconnectAccountId: account.accountId,
              reconnectConnectionId: connection.connectionId,
              sourceAccountKnown: false,
              error: errorStr,
            },
            `web reconnect: forcing reconnect for ${accountLabel} after a process-wide rejection (source account unknown)`,
          );
          controller.forceClose({
            status: 499,
            isLoggedOut: false,
            error: reason,
          });
          return true;
        }),
      );

      const { e164: selfE164 } = readWebSelfId(account.authDir);
      const connectRoute = resolveAgentRoute({
        cfg,
        channel: "whatsapp",
        accountId: account.accountId,
      });
      const normalizedAccountId = normalizeReconnectAccountId(account.accountId);
      const connectionNotice = {
        sessionKey: connectRoute.sessionKey,
        contextKey: `whatsapp:connection:${normalizedAccountId}`,
        replace: true,
      };
      enqueueSystemEvent(
        `WhatsApp gateway connected${selfE164 ? ` as ${selfE164}` : ""}.`,
        connectionNotice,
      );

      const drainDeliveries = (mode: "reconnect" | "periodic") => {
        void drainPendingDeliveries({
          drainKey: `whatsapp:${normalizedAccountId}`,
          logLabel: `WhatsApp ${mode} drain`,
          cfg,
          log: reconnectLogger,
          selectEntry: (entry) => ({
            match:
              entry.channel === "whatsapp" &&
              normalizeReconnectAccountId(entry.accountId) === normalizedAccountId,
            bypassBackoff:
              mode === "reconnect" &&
              (entry.connectionRetryAt !== undefined ||
                isNoListenerReconnectError(entry.lastError)),
          }),
        }).catch((err: unknown) => {
          reconnectLogger.warn(
            {
              accountId: account.accountId,
              connectionId: connection.connectionId,
              error: String(err),
            },
            `${mode} drain failed`,
          );
        });
      };
      drainDeliveries("reconnect");
      const periodicDrainInterval = setInterval(() => drainDeliveries("periodic"), 30_000);

      const inboundPolicy = resolveWhatsAppInboundPolicy({
        cfg,
        accountId: account.accountId,
        selfE164: selfE164 ?? null,
      });
      let groupScope: string;
      if (inboundPolicy.groupPolicy === "disabled") {
        groupScope = "groups disabled by groupPolicy";
      } else if (
        inboundPolicy.groupPolicy === "allowlist" &&
        !inboundPolicy.groupAllowFrom.length
      ) {
        groupScope = "group inbound blocked by empty groupPolicy allowlist";
      } else {
        const groups = inboundPolicy.account.groups ?? {};
        if (Object.keys(groups).length === 0) {
          const suffix =
            inboundPolicy.groupPolicy === "allowlist"
              ? "sender allowlist configured"
              : "no group allowlist configured";
          groupScope = `all groups; ${suffix}`;
        } else if (Object.hasOwn(groups, "*")) {
          groupScope = "all groups; wildcard configured";
        } else {
          const explicitGroupCount = Object.keys(groups).length;
          const groupLabel = explicitGroupCount === 1 ? "group" : "groups";
          groupScope = `${explicitGroupCount} configured ${groupLabel}`;
        }
      }
      whatsappLog.info(
        `${accountLabel} Listening for WhatsApp inbound messages (DM + ${groupScope}).`,
      );
      if (process.stdout.isTTY || process.stderr.isTTY) {
        whatsappLog.raw("Ctrl+C to stop.");
      }

      if (!keepAlive) {
        clearInterval(periodicDrainInterval);
        approvalContextLease?.dispose();
        await controller.shutdown();
        return;
      }

      const reason = await controller.waitForClose().finally(() => {
        clearInterval(periodicDrainInterval);
        approvalContextLease?.dispose();
      });
      if (stopRequested() || sigintStop || reason === "aborted") {
        await controller.shutdown();
        break;
      }

      const decision = controller.resolveCloseDecision(reason);
      if (decision === "aborted") {
        await controller.shutdown();
        break;
      }
      statusController.noteReconnectAttempts(controller.getReconnectAttempts());

      reconnectLogger.info(
        {
          accountId: account.accountId,
          connectionId: connection.connectionId,
          status: decision.normalized.statusLabel,
          loggedOut: decision.normalized.isLoggedOut,
          reconnectAttempts: decision.reconnectAttempts,
          error: decision.normalized.errorText,
        },
        "web reconnect: connection closed",
      );

      enqueueSystemEvent(
        `WhatsApp gateway disconnected (status ${decision.normalized.statusLabel})`,
        connectionNotice,
      );

      if (decision.action === "stop") {
        await controller.closeCurrentConnection();
        statusController.noteClose({
          statusCode: decision.normalized.statusCode,
          loggedOut: decision.normalized.isLoggedOut,
          error: decision.normalized.errorText,
          reconnectAttempts: decision.reconnectAttempts,
          healthState: decision.healthState,
        });

        if (decision.healthState === "logged-out") {
          logAccountError(
            `WhatsApp session logged out. Run \`${accountCommand("login")}\` to relink.`,
          );
        } else if (decision.healthState === "conflict") {
          reconnectLogger.warn(
            {
              accountId: account.accountId,
              connectionId: connection.connectionId,
              status: decision.normalized.statusLabel,
              error: decision.normalized.errorText,
            },
            "web reconnect: non-retryable close status; stopping monitor",
          );
          logAccountError(
            `WhatsApp Web connection closed (status ${decision.normalized.statusLabel}: session conflict). Resolve conflicting WhatsApp Web sessions, then restart the channel. To force a fresh QR, run \`${accountCommand("logout")}\` before \`${accountCommand("login")}\`. Stopping web monitoring.`,
          );
        } else {
          reconnectLogger.warn(
            {
              accountId: account.accountId,
              connectionId: connection.connectionId,
              status: decision.normalized.statusLabel,
              reconnectAttempts: decision.reconnectAttempts,
              maxAttempts: reconnectPolicy.maxAttempts,
            },
            "web reconnect: max attempts reached; continuing in degraded mode",
          );
          logAccountError(
            `WhatsApp Web reconnect: max attempts reached (${decision.reconnectAttempts}/${reconnectPolicy.maxAttempts}). Stopping web monitoring.`,
          );
        }

        await controller.shutdown();
        break;
      }

      const isWatchdogRecoveryReconnect =
        decision.normalized.error === WHATSAPP_WATCHDOG_TIMEOUT_ERROR;
      statusController.noteClose({
        statusCode: decision.normalized.statusCode,
        error: decision.normalized.errorText,
        reconnectAttempts: decision.reconnectAttempts,
        healthState: decision.healthState,
        watchdogRecovery: isWatchdogRecoveryReconnect,
      });
      reconnectLogger.info(
        {
          accountId: account.accountId,
          connectionId: connection.connectionId,
          status: decision.normalized.statusLabel,
          reconnectAttempts: decision.reconnectAttempts,
          maxAttempts: reconnectPolicy.maxAttempts || "unlimited",
          delayMs: decision.delayMs,
        },
        "web reconnect: scheduling retry",
      );
      const reconnectMessage = isWatchdogRecoveryReconnect
        ? `WhatsApp Web watchdog is recovering a stale connection (status ${decision.normalized.statusLabel}). Retry ${decision.reconnectAttempts}/${reconnectPolicy.maxAttempts || "∞"} in ${formatDurationPrecise(decision.delayMs ?? 0)}.`
        : `WhatsApp Web connection closed (status ${decision.normalized.statusLabel}). Retry ${decision.reconnectAttempts}/${reconnectPolicy.maxAttempts || "∞"} in ${formatDurationPrecise(decision.delayMs ?? 0)}… (${decision.normalized.errorText})`;
      if (isWatchdogRecoveryReconnect) {
        runtime.log(warn(`${accountLabel} ${reconnectMessage}`));
      } else {
        logAccountError(reconnectMessage);
      }
      await controller.closeCurrentConnection();
      try {
        await controller.waitBeforeRetry(decision.delayMs ?? 0);
      } catch {
        break;
      }
    }
  } finally {
    statusController.markStopped();
    process.removeListener("SIGINT", handleSigint);
    await controller.shutdown();
  }
}
