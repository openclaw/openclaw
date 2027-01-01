import { DEFAULT_ACCOUNT_ID, type OpenClawConfig } from "openclaw/plugin-sdk/account-resolution";
import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { extractErrorCode, toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-local-roots";
import { resolveOutboundMediaAccessForConfig } from "openclaw/plugin-sdk/outbound-media";
import { resolveOutboundMediaUrls, type ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { buildAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { registerPluginHttpRoute } from "openclaw/plugin-sdk/webhook-ingress";
import { listAccountIds, resolveAccount } from "./accounts.js";
import { sendMessage, sendMessageWithStatus } from "./client.js";
import {
  resolveSynologyPublicWebhookRouteKey,
  SynologyAttachmentError,
  SynologyAttachmentUnconfirmedError,
} from "./hosted-media-route.js";
import { getSynologyRuntime } from "./runtime.js";
import { sendSynologyAttachment } from "./send-media.js";
import type { ResolvedSynologyChatAccount } from "./types.js";
import {
  createWebhookHandler,
  processSynologyWebhookIngressEvent,
  type WebhookHandlerDeps,
} from "./webhook-handler.js";
import { createSynologyIngressMonitor } from "./webhook-ingress.js";

const CHANNEL_ID = "synology-chat";
const ATTACHMENT_FAILURE_NOTICE =
  "⚠️ One or more files may not have arrived. Ask for them again. If that fails, whoever runs this assistant can find the reason in the Gateway log.";

type SynologyGatewayLog = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
};
type SynologyGatewayStartupIssueCode =
  | "disabled"
  | "missing-credentials"
  | "empty-allowlist"
  | "empty-open-allowlist"
  | "inherited-shared-webhook-path"
  | "duplicate-webhook-path"
  | "duplicate-webhook-url";
type SynologyGatewayStartupIssue = ReturnType<typeof buildStartupIssue>;

const activeRouteCleanups = new Map<string, () => Promise<void>>();

function buildStartupIssue(
  code: SynologyGatewayStartupIssueCode,
  message: string,
  logLevel: "info" | "warn" = "warn",
) {
  return { code, logLevel, message };
}

function createUnknownArgsLogAdapter(
  log?: SynologyGatewayLog,
): WebhookHandlerDeps["log"] | undefined {
  if (!log) {
    return undefined;
  }
  const formatArg = (value: unknown): string =>
    typeof value === "string" ? value : value instanceof Error ? value.message : "";
  const formatArgs = (args: unknown[]): string => args.map(formatArg).filter(Boolean).join(": ");
  return {
    info: (...args) => log.info?.(formatArgs(args)),
    warn: (...args) => log.warn?.(formatArgs(args)),
    error: (...args) => log.error?.(formatArgs(args)),
  };
}

function collectSynologyGatewayStartupIssues(params: {
  cfg: OpenClawConfig;
  account: ResolvedSynologyChatAccount;
  accountId: string;
}): SynologyGatewayStartupIssue[] {
  const { cfg, account, accountId } = params;
  const issues: SynologyGatewayStartupIssue[] = [];

  if (!account.enabled) {
    issues.push(
      buildStartupIssue("disabled", `account ${accountId} is disabled, skipping`, "info"),
    );
    return issues;
  }
  if (!account.token || !account.incomingUrl) {
    issues.push(
      buildStartupIssue(
        "missing-credentials",
        `account ${accountId} not fully configured (missing token or incomingUrl)`,
      ),
    );
  }
  if (account.dmPolicy === "allowlist" && account.allowedUserIds.length === 0) {
    issues.push(
      buildStartupIssue(
        "empty-allowlist",
        `account ${accountId} has dmPolicy=allowlist but empty allowedUserIds; refusing to start route`,
      ),
    );
  }
  if (account.dmPolicy === "open" && account.allowedUserIds.length === 0) {
    issues.push(
      buildStartupIssue(
        "empty-open-allowlist",
        `account ${accountId} has dmPolicy=open but empty allowedUserIds; add allowedUserIds=["*"] for public DMs or set explicit user IDs`,
      ),
    );
  }

  const accountIds = listAccountIds(cfg);
  const isMultiAccount = accountIds.length > 1;
  if (
    isMultiAccount &&
    accountId !== DEFAULT_ACCOUNT_ID &&
    account.webhookPathSource === "inherited-base" &&
    !account.dangerouslyAllowInheritedWebhookPath
  ) {
    issues.push(
      buildStartupIssue(
        "inherited-shared-webhook-path",
        `account ${accountId} must set an explicit webhookPath in multi-account setups; refusing inherited shared path. Set channels.synology-chat.accounts.${accountId}.webhookPath or opt in with dangerouslyAllowInheritedWebhookPath=true.`,
      ),
    );
  }

  const conflictingAccounts: string[] = [];
  const conflictingPublicAccounts: string[] = [];
  const publicRouteKey = resolveSynologyPublicWebhookRouteKey(account.webhookUrl);
  for (const candidateId of accountIds) {
    if (candidateId === accountId) {
      continue;
    }
    const candidate = resolveAccount(cfg, candidateId);
    if (!candidate.enabled) {
      continue;
    }
    if (candidate.webhookPath === account.webhookPath) {
      conflictingAccounts.push(candidateId);
    }
    if (
      publicRouteKey &&
      resolveSynologyPublicWebhookRouteKey(candidate.webhookUrl) === publicRouteKey
    ) {
      conflictingPublicAccounts.push(candidateId);
    }
  }
  if (conflictingAccounts.length > 0) {
    issues.push(
      buildStartupIssue(
        "duplicate-webhook-path",
        `account ${accountId} conflicts on webhookPath ${account.webhookPath} with ${conflictingAccounts.join(", ")}; refusing to start ambiguous shared route.`,
      ),
    );
  }

  if (conflictingPublicAccounts.length > 0) {
    issues.push(
      buildStartupIssue(
        "duplicate-webhook-url",
        `account ${accountId} conflicts on webhookUrl with ${conflictingPublicAccounts.join(", ")}; refusing to start ambiguous public route. Set a unique externally reachable callback URL for each account.`,
      ),
    );
  }

  return issues;
}

export function collectSynologyGatewayRoutingFindings(params: {
  cfg: OpenClawConfig;
  account: ResolvedSynologyChatAccount;
}) {
  return collectSynologyGatewayStartupIssues({
    cfg: params.cfg,
    account: params.account,
    accountId: params.account.accountId,
  })
    .filter(
      (issue) =>
        issue.code === "inherited-shared-webhook-path" ||
        issue.code === "duplicate-webhook-path" ||
        issue.code === "duplicate-webhook-url",
    )
    .map((issue) => ({
      checkId: `channels.synology-chat.routing.${issue.code}`,
      severity: issue.code === "duplicate-webhook-url" ? ("critical" as const) : ("warn" as const),
      title: "Synology Chat security warning",
      detail: `Synology Chat: ${issue.message}`,
    }));
}

export function validateSynologyGatewayAccountStartup(params: {
  cfg: OpenClawConfig;
  account: ResolvedSynologyChatAccount;
  accountId: string;
  log?: SynologyGatewayLog;
}): { ok: true } | { ok: false } {
  const issues = collectSynologyGatewayStartupIssues(params);
  if (issues.length > 0) {
    for (const issue of issues) {
      params.log?.[issue.logLevel]?.(`Synology Chat ${issue.message}`);
    }
    return { ok: false };
  }
  return { ok: true };
}

function describeAttachmentFailure(error: unknown): string {
  if (error instanceof SynologyAttachmentError) {
    return error.message;
  }
  const code = extractErrorCode(error);
  const status = extractErrorCode({ code: (error as { status?: unknown } | undefined)?.status });
  const details = [
    code && /^[\w-]{1,40}$/.test(code) ? code : undefined,
    status && /^\d{3}$/.test(status) ? `HTTP ${status}` : undefined,
  ].filter(Boolean);
  return `The file could not be loaded${details.length > 0 ? ` (${details.join(", ")})` : ""}.`;
}

type AttachmentNoticeState = { status?: "owed" | "unconfirmed"; signal?: AbortSignal };

async function sendAttachmentNotice(
  account: ResolvedSynologyChatAccount,
  to: string,
  state: AttachmentNoticeState,
) {
  if (state.status === "unconfirmed") {
    return false;
  }
  state.status = undefined;
  const { status } = await sendMessageWithStatus(
    account.incomingUrl,
    ATTACHMENT_FAILURE_NOTICE,
    to,
    account.allowInsecureSsl,
    async () => state.signal?.throwIfAborted(),
  );
  if (status === "indeterminate") {
    state.status = "unconfirmed";
  }
  return status === "accepted";
}

async function deliverSynologyReply(
  params: Omit<Parameters<typeof sendSynologyAttachment>[0], "mediaUrl" | "caption"> & {
    payload: ReplyPayload;
    isFinal: boolean;
    noticeState: AttachmentNoticeState;
    log?: WebhookHandlerDeps["log"];
  },
) {
  const { payload, isFinal, noticeState, log, ...target } = params;
  let visibleReplySent = false;
  let partialError: Error | undefined;
  if (payload.text) {
    try {
      visibleReplySent = Boolean(
        await sendMessage(
          target.account.incomingUrl,
          payload.text,
          target.to,
          target.account.allowInsecureSsl,
        ),
      );
      if (!visibleReplySent) {
        if (!isFinal) {
          return { visibleReplySent };
        }
        partialError = createChannelPartialDeliveryError(
          new Error("Synology Chat did not accept the reply text"),
          { visibleReplySent: true, content: "" },
        );
      }
    } catch (error) {
      if (!isChannelPartialDeliveryError(error)) {
        throw error;
      }
      partialError = toErrorObject(error, "Synology Chat partial reply delivery failed");
      visibleReplySent = true;
    }
  }
  let attachmentFailed = false;
  let attachmentUnconfirmed = false;
  for (const mediaUrl of resolveOutboundMediaUrls(payload)) {
    if (target.signal?.aborted) {
      break;
    }
    try {
      await sendSynologyAttachment({ ...target, mediaUrl });
      visibleReplySent = true;
    } catch (error) {
      if (target.signal?.aborted) {
        break;
      }
      attachmentFailed = true;
      attachmentUnconfirmed ||= error instanceof SynologyAttachmentUnconfirmedError;
      log?.error?.(`Reply attachment failed: ${describeAttachmentFailure(error)}`);
    }
  }
  if (attachmentFailed) {
    let noticeSent = false;
    let noticeError: unknown;
    try {
      noticeSent = await sendAttachmentNotice(target.account, target.to, noticeState);
    } catch (error) {
      noticeError = error;
    }
    if (!noticeSent && !target.signal?.aborted) {
      const failure = attachmentUnconfirmed
        ? new Error("Synology Chat did not confirm an attachment or accept the failure notice")
        : toErrorObject(noticeError, "Synology Chat did not accept the attachment failure notice");
      const leftToFinal = !visibleReplySent && !isFinal && !noticeError && !attachmentUnconfirmed;
      if (!isFinal && !leftToFinal) {
        noticeState.status ??= "owed";
      }
      if (!visibleReplySent && !leftToFinal) {
        throw failure;
      }
      partialError ??= createChannelPartialDeliveryError(failure, {
        visibleReplySent: true,
        content: payload.text ?? "",
      });
    }
    visibleReplySent ||= noticeSent;
  }
  if (partialError && visibleReplySent) {
    throw partialError;
  }
  return { visibleReplySent };
}

async function sendOwedAttachmentNotice(
  account: ResolvedSynologyChatAccount,
  to: string,
  state: AttachmentNoticeState,
  log?: WebhookHandlerDeps["log"],
) {
  if (state.status !== "owed" || state.signal?.aborted) {
    return;
  }
  const sent = await sendAttachmentNotice(account, to, state).catch(() => false);
  if (!sent && !state.signal?.aborted) {
    log?.error?.("Reply attachment failure notice could not be sent");
  }
}

export async function registerSynologyWebhookRoute(params: {
  cfg: OpenClawConfig;
  account: ResolvedSynologyChatAccount;
  log?: SynologyGatewayLog;
  abortSignal?: AbortSignal;
}): Promise<() => Promise<void>> {
  const { cfg, account, log } = params;
  const routeKey = `${account.accountId}:${account.webhookPath}`;
  const previousCleanup = activeRouteCleanups.get(routeKey);
  if (previousCleanup) {
    log?.info?.(`Deregistering stale route before re-registering: ${account.webhookPath}`);
    await previousCleanup();
  }

  const logAdapter = createUnknownArgsLogAdapter(log);
  const ingress = createSynologyIngressMonitor({
    accountId: account.accountId,
    runtime: {
      error: (message) => log?.error?.(message),
    },
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    dispatch: async (rawEvent, lifecycle) => {
      await processSynologyWebhookIngressEvent({
        account,
        rawEvent,
        lifecycle,
        log: logAdapter,
        deliver: async (msg, turnAdoptionLifecycle) => {
          const rt = getSynologyRuntime();
          // SAFETY: Routing and inbound preparation only read the host-validated config snapshot.
          const currentCfg = rt.config.current() as OpenClawConfig;

          const sendUserId = msg.chatUserId ?? msg.from;
          const route = rt.channel.routing.resolveAgentRoute({
            cfg: currentCfg,
            channel: CHANNEL_ID,
            accountId: account.accountId,
            peer: { kind: "direct", id: msg.from },
          });
          const sessionKey = buildAgentSessionKey({
            agentId: route.agentId,
            channel: CHANNEL_ID,
            accountId: account.accountId,
            peer: { kind: "direct", id: msg.from },
            dmScope: "per-account-channel-peer",
            identityLinks: currentCfg.session?.identityLinks,
          });

          const noticeState: AttachmentNoticeState = {};
          await rt.channel.inbound.run({
            channel: CHANNEL_ID,
            accountId: account.accountId,
            raw: msg,
            ...(turnAdoptionLifecycle ? { turnAdoptionLifecycle } : {}),
            adapter: {
              ingest: (message) => ({
                id: message.messageId,
                timestamp: Date.now(),
                rawText: message.body,
                textForAgent: message.body,
                textForCommands: message.body,
                raw: message,
              }),
              resolveTurn: async (input) => {
                const chatKind =
                  msg.chatType === "group" || msg.chatType === "channel" ? msg.chatType : "direct";
                const channelIngress = await msg.resolveChannelIngress({
                  agentId: route.agentId,
                  sessionKey,
                  messageId: input.id,
                  inboundEventKind: "user_request",
                });
                const msgCtx = rt.channel.inbound.buildContext({
                  channelIngress,
                  channel: CHANNEL_ID,
                  accountId: account.accountId,
                  messageId: input.id,
                  timestamp: input.timestamp,
                  from: `synology-chat:${msg.from}`,
                  sender: {
                    id: msg.from,
                    name: msg.senderName,
                  },
                  conversation: {
                    kind: chatKind,
                    id: msg.from,
                    label: msg.senderName || msg.from,
                  },
                  route: {
                    agentId: route.agentId,
                    dmScope: route.dmScope,
                    accountId: account.accountId,
                    routeSessionKey: sessionKey,
                    dispatchSessionKey: sessionKey,
                  },
                  reply: {
                    to: `synology-chat:${msg.from}`,
                  },
                  message: {
                    rawBody: input.rawText,
                    commandBody: input.textForCommands,
                    bodyForAgent: input.textForAgent,
                  },
                  extra: {
                    ChatType: msg.chatType,
                    CommandAuthorized: msg.commandAuthorized,
                  },
                });
                return {
                  cfg: currentCfg,
                  channel: CHANNEL_ID,
                  accountId: account.accountId,
                  route: {
                    agentId: route.agentId,
                    dmScope: route.dmScope,
                    sessionKey: route.sessionKey,
                  },
                  ctxPayload: msgCtx,
                  delivery: {
                    durable: () => ({
                      to: sendUserId,
                    }),
                    deliver: async (payload, info) => {
                      noticeState.signal = info.abortSignal;
                      return await deliverSynologyReply({
                        account,
                        to: sendUserId,
                        payload,
                        isFinal: info.kind === "final",
                        noticeState,
                        log: logAdapter,
                        signal: info.abortSignal,
                        mediaAccess: resolveOutboundMediaAccessForConfig(currentCfg),
                        mediaLocalRoots: getAgentScopedMediaLocalRoots(currentCfg, route.agentId),
                      });
                    },
                  },
                  dispatcherOptions: {
                    onReplyStart: () => {
                      logAdapter?.info?.(`Agent reply started for ${msg.from}`);
                    },
                  },
                  record: {
                    onRecordError: (err) => {
                      logAdapter?.info?.(`Session metadata update failed for ${msg.from}`, err);
                    },
                  },
                };
              },
            },
          });
          await sendOwedAttachmentNotice(account, sendUserId, noticeState, logAdapter);
        },
      });
    },
  });
  ingress.start();
  const handler = createWebhookHandler({
    account,
    trustedProxies: cfg.gateway?.trustedProxies,
    allowRealIpFallback: cfg.gateway?.allowRealIpFallback === true,
    receive: ingress.receive,
    log: logAdapter,
  });
  let unregister: () => void;
  try {
    unregister = registerPluginHttpRoute({
      path: account.webhookPath,
      auth: "plugin",
      pluginId: CHANNEL_ID,
      accountId: account.accountId,
      log: (msg: string) => log?.info?.(msg),
      throwOnFailure: true,
      handler: async (req, res) => {
        const { tryHandleSynologyHostedMediaRequest } = await import("./outbound-media.js");
        if (await tryHandleSynologyHostedMediaRequest(req, res, account)) {
          return true;
        }
        return await handler(req, res);
      },
    });
  } catch (error) {
    await ingress.stop();
    throw error;
  }
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      try {
        unregister();
      } finally {
        try {
          await ingress.stop();
        } finally {
          if (activeRouteCleanups.get(routeKey) === cleanup) {
            activeRouteCleanups.delete(routeKey);
          }
        }
      }
    })();
    return cleanupPromise;
  };
  activeRouteCleanups.set(routeKey, cleanup);
  return cleanup;
}
