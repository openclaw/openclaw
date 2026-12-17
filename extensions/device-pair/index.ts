import { rm } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  definePluginEntry,
  type OpenClawPluginApi,
  type PluginCommandContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

const loadDevicePairApiModule = createLazyRuntimeModule(() => import("./api.js"));

const loadNotifyModule = createLazyRuntimeModule(() => import("./notify.js"));

const loadPairCommandApproveModule = createLazyRuntimeModule(
  () => import("./pair-command-approve.js"),
);

const loadPairCommandAuthModule = createLazyRuntimeModule(() => import("./pair-command-auth.js"));

function formatDurationMinutes(expiresAtMs: number): string {
  const msRemaining = Math.max(0, expiresAtMs - Date.now());
  const minutes = Math.max(1, Math.ceil(msRemaining / 60_000));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

type DevicePairPluginConfig = {
  publicUrl?: string;
};

type SetupPayload = Awaited<ReturnType<typeof issueSetupPayload>>;

type QrCommandContext = Pick<
  PluginCommandContext,
  "channel" | "senderId" | "from" | "to" | "accountId" | "messageThreadId"
>;

const QR_SUPPORTED_CHANNELS = new Set([
  "telegram",
  "discord",
  "slack",
  "signal",
  "imessage",
  "whatsapp",
]);

function describeSecureMobilePairingFix(source?: string): string {
  const sourceNote = source ? ` Resolved source: ${source}.` : "";
  return (
    "Tailscale and public mobile pairing require a secure gateway URL (wss://) or Tailscale Serve/Funnel." +
    sourceNote +
    " Fix: use a private LAN address, prefer gateway.tailscale.mode=serve, or set " +
    "gateway.remote.url / plugins.entries.device-pair.config.publicUrl to a wss:// URL. " +
    "ws:// setup codes are only valid for localhost/loopback, private LAN addresses, .local hosts, or the Android emulator."
  );
}

function normalizeHostForIpCheck(host: string): string {
  let normalized = normalizeLowercaseStringOrEmpty(host);
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  if (normalized.endsWith(".")) {
    normalized = normalized.slice(0, -1);
  }
  const zoneIndex = normalized.indexOf("%");
  if (zoneIndex >= 0) {
    normalized = normalized.slice(0, zoneIndex);
  }
  return normalized;
}

const LOOPBACK_BLOCKLIST = new BlockList();
LOOPBACK_BLOCKLIST.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK_BLOCKLIST.addAddress("::1", "ipv6");

const PRIVATE_LAN_BLOCKLIST = new BlockList();
PRIVATE_LAN_BLOCKLIST.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_LAN_BLOCKLIST.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_LAN_BLOCKLIST.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE_LAN_BLOCKLIST.addSubnet("169.254.0.0", 16, "ipv4");
PRIVATE_LAN_BLOCKLIST.addSubnet("fc00::", 7, "ipv6");
PRIVATE_LAN_BLOCKLIST.addSubnet("fe80::", 10, "ipv6");

function matchesIpBlockList(address: string, blockList: BlockList): boolean {
  const family = isIP(address);
  return family === 4
    ? blockList.check(address, "ipv4")
    : family === 6
      ? blockList.check(address, "ipv6")
      : false;
}

function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHostForIpCheck(host);
  return normalized === "localhost" || matchesIpBlockList(normalized, LOOPBACK_BLOCKLIST);
}

function isPrivateLanCleartextHost(host: string): boolean {
  const normalized = normalizeHostForIpCheck(host);
  return normalized.endsWith(".local") || matchesIpBlockList(normalized, PRIVATE_LAN_BLOCKLIST);
}

function isMobilePairingCleartextAllowedHost(host: string): boolean {
  const normalized = normalizeHostForIpCheck(host);
  return (
    isLoopbackHost(normalized) || normalized === "10.0.2.2" || isPrivateLanCleartextHost(normalized)
  );
}

function validateMobilePairingUrl(url: string, source?: string): string | null {
  const parsed = URL.parse(url);
  if (!parsed) {
    return "Resolved mobile pairing URL is invalid.";
  }
  const protocol =
    parsed.protocol === "https:" ? "wss:" : parsed.protocol === "http:" ? "ws:" : parsed.protocol;
  if (protocol === "wss:") {
    return null;
  }
  if (protocol !== "ws:" || isMobilePairingCleartextAllowedHost(parsed.hostname)) {
    return null;
  }
  return describeSecureMobilePairingFix(source);
}

function isFullAccessMobilePairingUrl(url: string): boolean {
  const parsed = URL.parse(url);
  return (
    parsed?.protocol === "wss:" || (parsed?.protocol === "ws:" && isLoopbackHost(parsed.hostname))
  );
}

async function resolveMobilePairingGatewayUrl(api: OpenClawPluginApi) {
  const { resolvePairingGatewayUrl, runPluginCommandWithTimeout } = await loadDevicePairApiModule();
  const pluginCfg = (api.pluginConfig ?? {}) as DevicePairPluginConfig;
  const result = await resolvePairingGatewayUrl(api.config, {
    env: process.env,
    publicUrl: pluginCfg.publicUrl,
    publicOriginPreference: "mobile",
    urlPathMode: "origin-only",
    networkInterfaces: os.networkInterfaces,
    runCommandWithTimeout: (argv, opts) =>
      runPluginCommandWithTimeout({ argv, timeoutMs: opts.timeoutMs }),
  });
  if (!result.url) {
    return result;
  }
  const mobilePairingUrlError = validateMobilePairingUrl(result.url, result.source);
  if (mobilePairingUrlError) {
    return { error: mobilePairingUrlError };
  }
  return result;
}

function encodeSetupCode(payload: SetupPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function buildPairingFlowLines(stepTwo: string): string[] {
  return [
    "1) In the OpenClaw iOS app, open Settings → Gateway and tap Add Gateway or Upgrade access. If the QR scanner is already open, tap Paste setup code instead.",
    `2) ${stepTwo}`,
    "3) Back here, run /pair approve",
  ];
}

function buildSecurityNoticeLines(params: {
  kind: "setup code" | "QR code";
  expiresAtMs: number;
  markdown?: boolean;
}): string[] {
  const cleanupCommand = params.markdown ? "`/pair cleanup`" : "/pair cleanup";
  const securityPrefix = params.markdown ? "- " : "";
  const importantLine = params.markdown
    ? `**Important:** Run ${cleanupCommand} after pairing finishes.`
    : params.kind === "setup code"
      ? `IMPORTANT: Run ${cleanupCommand} when you’re done with this setup code.`
      : `IMPORTANT: After pairing finishes, run ${cleanupCommand}.`;
  return [
    `${securityPrefix}Security: single-use bootstrap token`,
    `${securityPrefix}Expires: ${formatDurationMinutes(params.expiresAtMs)}`,
    "",
    importantLine,
    `If this ${params.kind} leaks, run ${cleanupCommand} immediately.`,
  ];
}

function buildQrFollowUpLines(autoNotifyArmed: boolean): string[] {
  return autoNotifyArmed
    ? [
        "After scanning, wait here for the pairing request ping.",
        "I’ll auto-ping here when the pairing request arrives, then auto-disable.",
        "If the ping does not arrive, run `/pair approve latest` manually.",
      ]
    : ["After scanning, run `/pair approve` to complete pairing."];
}

function formatSetupReply(
  payload: SetupPayload,
  authLabel: string,
  heading = "Pairing setup code generated.",
): string {
  const setupCode = encodeSetupCode(payload);
  return [
    heading,
    "",
    ...buildPairingFlowLines("Paste the setup code below and tap Connect"),
    "",
    "Setup code:",
    setupCode,
    "",
    `Gateway: ${payload.url}`,
    `Auth: ${authLabel}`,
    ...buildAccessLines(payload),
    ...buildSecurityNoticeLines({
      kind: "setup code",
      expiresAtMs: payload.expiresAtMs,
    }),
  ].join("\n");
}

function formatSetupInstructions(expiresAtMs: number): string {
  return [
    "Pairing setup code generated.",
    "",
    ...buildPairingFlowLines("Paste the setup code from the next message and tap Connect"),
    "",
    ...buildSecurityNoticeLines({
      kind: "setup code",
      expiresAtMs,
    }),
  ].join("\n");
}

function buildQrInfoLines(params: {
  payload: SetupPayload;
  authLabel: string;
  autoNotifyArmed: boolean;
  markdown?: boolean;
}): string[] {
  const prefix = params.markdown ? "- " : "";
  return [
    `${prefix}Gateway: ${params.payload.url}`,
    `${prefix}Auth: ${params.authLabel}`,
    ...buildAccessLines(params.payload, params.markdown),
    ...buildSecurityNoticeLines({
      kind: "QR code",
      expiresAtMs: params.payload.expiresAtMs,
      markdown: params.markdown,
    }),
    "",
    ...buildQrFollowUpLines(params.autoNotifyArmed),
    "",
    "If your camera still won’t lock on, run `/pair` for a pasteable setup code.",
  ];
}

function resolveQrReplyTarget(ctx: QrCommandContext): string {
  if (ctx.channel === "discord") {
    const senderId = normalizeOptionalString(ctx.senderId) ?? "";
    if (senderId) {
      return senderId.startsWith("user:") || senderId.startsWith("channel:")
        ? senderId
        : `user:${senderId}`;
    }
  }
  return (
    normalizeOptionalString(ctx.senderId) ||
    normalizeOptionalString(ctx.from) ||
    normalizeOptionalString(ctx.to) ||
    ""
  );
}

function buildAccessLines(payload: SetupPayload, markdown = false): string[] {
  const prefix = markdown ? "- " : "";
  return [
    `${prefix}Access: ${payload.access}`,
    ...(payload.accessDowngraded
      ? [
          `${prefix}Plaintext ws:// was limited for safety. Use wss:// or Tailscale Serve, then generate a new code for full access.`,
        ]
      : []),
  ];
}

async function issueSetupPayload(params: {
  url: string;
  allowFullAccess: boolean;
  assertCurrent?: () => void;
}) {
  const assertCurrent = params.assertCurrent;
  const { issueDeviceBootstrapToken, PAIRING_SETUP_BOOTSTRAP_PROFILE } =
    await loadDevicePairApiModule();
  const hasPlaintextRoute = !isFullAccessMobilePairingUrl(params.url);
  const fullAccess = params.allowFullAccess && !hasPlaintextRoute;
  const accessDowngraded = params.allowFullAccess && hasPlaintextRoute;
  const issuedBootstrap = await issueDeviceBootstrapToken({
    ...(assertCurrent ? { assertCurrent } : {}),
    profile: fullAccess
      ? {
          roles: [...PAIRING_SETUP_BOOTSTRAP_PROFILE.roles],
          scopes: ["operator.admin", ...PAIRING_SETUP_BOOTSTRAP_PROFILE.scopes],
          purpose: "mobile-full",
        }
      : PAIRING_SETUP_BOOTSTRAP_PROFILE,
  });
  return {
    url: params.url,
    bootstrapToken: issuedBootstrap.token,
    expiresAtMs: issuedBootstrap.expiresAtMs,
    access: fullAccess ? ("full" as const) : ("limited" as const),
    ...(accessDowngraded ? { accessDowngraded: true as const } : {}),
  };
}

export default definePluginEntry({
  id: "device-pair",
  name: "Device Pair",
  description: "QR/bootstrap pairing helpers for OpenClaw devices",
  register(api: OpenClawPluginApi) {
    api.registerService({
      id: "device-pair-notifier",
      apiVersion: 2,
      start: async ({ scheduler }) => {
        const { startPairingNotifier } = await loadNotifyModule();
        startPairingNotifier(api, scheduler);
      },
    });

    api.registerCommand({
      name: "pair",
      description: "Generate setup codes and approve device pairing requests.",
      acceptsArgs: true,
      clientPresentation: {
        when: "no-arguments",
        action: { kind: "device-pairing" },
      },
      requiredScopes: ["operator.pairing"],
      handler: async (ctx) => {
        const assertAdmittedOwner = ctx.assertOwnerCurrent;
        const args = normalizeOptionalString(ctx.args) ?? "";
        const tokens = args.split(/\s+/).filter(Boolean);
        const action = normalizeLowercaseStringOrEmpty(tokens[0]);
        const gatewayClientScopes = Array.isArray(ctx.gatewayClientScopes)
          ? ctx.gatewayClientScopes
          : undefined;
        const { resolveAuthLabel, resolvePairingCommandAuthState } =
          await loadPairCommandAuthModule();
        const authState = resolvePairingCommandAuthState({
          channel: ctx.channel,
          gatewayClientScopes,
          senderIsOwner: ctx.senderIsOwner,
        });
        const assertOwnerCurrent = authState.isInternalGatewayCaller
          ? undefined
          : assertAdmittedOwner;
        api.logger.info?.(
          `device-pair: /pair invoked channel=${ctx.channel} sender=${ctx.senderId ?? "unknown"} action=${
            action || "new"
          }`,
        );

        if (authState.isMissingPairingPrivilege) {
          return { text: "⚠️ This command requires operator.pairing." };
        }
        assertOwnerCurrent?.();

        if (action === "status" || action === "pending") {
          const pairing = ctx.runtimeContext?.devicePairingV1;
          if (!pairing) {
            return { text: "Device pairing is unavailable for this command." };
          }
          const { formatPendingRequests } = await loadNotifyModule();
          const list = await pairing.list();
          assertOwnerCurrent?.();
          return { text: formatPendingRequests(list.pending) };
        }

        if (action === "notify") {
          const notifyAction = normalizeLowercaseStringOrEmpty(tokens[1]) || "status";
          const { handleNotifyCommand } = await loadNotifyModule();
          return await handleNotifyCommand({
            api,
            ctx: { ...ctx, assertOwnerCurrent },
            action: notifyAction,
          });
        }

        if (action === "approve") {
          const pairing = ctx.runtimeContext?.devicePairingV1;
          if (!pairing) {
            return { text: "Device pairing is unavailable for this command." };
          }
          const { approvePendingPairingRequest, selectPendingApprovalRequest } =
            await loadPairCommandApproveModule();
          const list = await pairing.list();
          const selected = selectPendingApprovalRequest({
            pending: list.pending,
            requested: normalizeOptionalString(tokens[1]),
          });
          if (selected.reply) {
            return selected.reply;
          }
          const pending = selected.pending;
          if (!pending) {
            return { text: "Pairing request not found." };
          }
          return await approvePendingPairingRequest({
            requestId: pending.requestId,
            pairing,
          });
        }

        if (action === "cleanup" || action === "clear" || action === "revoke") {
          const { clearDeviceBootstrapTokens } = await loadDevicePairApiModule();
          const cleared = await clearDeviceBootstrapTokens({ assertCurrent: assertOwnerCurrent });
          return {
            text:
              cleared.removed > 0
                ? `Invalidated ${cleared.removed} unused setup code${cleared.removed === 1 ? "" : "s"}.`
                : "No unused setup codes were active.",
          };
        }

        if (authState.isMissingSetupHandoffPrivilege) {
          return {
            text: "⚠️ Creating a device setup code requires operator.admin. Ask an administrator to create one.",
          };
        }

        const authLabelResult = resolveAuthLabel(api.config);
        if (authLabelResult.error) {
          return { text: `Error: ${authLabelResult.error}` };
        }
        const urlResult = await resolveMobilePairingGatewayUrl(api);
        if (!urlResult.url) {
          return { text: `Error: ${urlResult.error ?? "Gateway URL unavailable."}` };
        }
        const authLabel = authLabelResult.label ?? "auth";
        const setupRequest = {
          url: urlResult.url,
          allowFullAccess: authState.canIssueFullAccessSetup,
          assertCurrent: assertOwnerCurrent,
        };

        if (action === "qr") {
          const channel = ctx.channel;
          const target = resolveQrReplyTarget(ctx);
          let autoNotifyArmed = false;

          if (channel === "telegram" && target) {
            try {
              const { armPairNotifyOnce } = await loadNotifyModule();
              autoNotifyArmed = await armPairNotifyOnce({
                api,
                ctx: { ...ctx, assertOwnerCurrent },
              });
            } catch (err) {
              api.logger.warn?.(
                `device-pair: failed to arm one-shot pairing notify (${(err as Error)?.message ?? err})`,
              );
            }
          }

          let payload = await issueSetupPayload(setupRequest);
          let setupCode = encodeSetupCode(payload);

          const infoLines = buildQrInfoLines({
            payload,
            authLabel,
            autoNotifyArmed,
          });

          if (target && QR_SUPPORTED_CHANNELS.has(channel)) {
            let qrFilePath: string | undefined;
            try {
              const { resolvePreferredOpenClawTmpDir, writeQrPngTempFile } =
                await loadDevicePairApiModule();
              qrFilePath = (
                await writeQrPngTempFile(setupCode, {
                  tmpRoot: resolvePreferredOpenClawTmpDir(),
                  dirPrefix: "device-pair-qr-",
                  fileName: "pair-qr.png",
                })
              ).filePath;
              const mediaLocalRoots = [path.dirname(qrFilePath)];
              const accountId = normalizeOptionalString(ctx.accountId) || undefined;
              const adapter = await api.runtime.channel.outbound.loadAdapter(ctx.channel);
              const send = adapter?.sendMedia;
              if (send) {
                await send({
                  cfg: api.config,
                  to: target,
                  text: ["Scan this QR code with the OpenClaw iOS app:", "", ...infoLines].join(
                    "\n",
                  ),
                  ...(ctx.channel === "whatsapp" ? { verbose: false } : {}),
                  mediaUrl: qrFilePath,
                  mediaLocalRoots,
                  ...(ctx.messageThreadId != null &&
                  (ctx.channel === "telegram" || ctx.channel === "slack")
                    ? {
                        threadId:
                          ctx.channel === "slack"
                            ? String(ctx.messageThreadId)
                            : ctx.messageThreadId,
                      }
                    : {}),
                  ...(accountId ? { accountId } : {}),
                });
                return {
                  text:
                    `QR code sent above.\n` +
                    `Expires: ${formatDurationMinutes(payload.expiresAtMs)}\n` +
                    "IMPORTANT: Run /pair cleanup after pairing finishes.",
                };
              }
            } catch (err) {
              const { revokeDeviceBootstrapToken } = await loadDevicePairApiModule();
              api.logger.warn?.(
                `device-pair: QR image send failed channel=${channel}, falling back (${(err as Error)?.message ?? err})`,
              );
              await revokeDeviceBootstrapToken({ token: payload.bootstrapToken }).catch(() => {});
              payload = await issueSetupPayload(setupRequest);
              setupCode = encodeSetupCode(payload);
            } finally {
              if (qrFilePath) {
                await rm(path.dirname(qrFilePath), { recursive: true, force: true }).catch(
                  () => {},
                );
              }
            }
          }

          api.logger.info?.(`device-pair: QR fallback channel=${channel} target=${target}`);
          if (channel === "webchat") {
            return {
              text: [
                "Scan this QR code with the OpenClaw iOS app:",
                "",
                buildQrInfoLines({
                  payload,
                  authLabel,
                  autoNotifyArmed,
                  markdown: true,
                }).join("\n"),
              ].join("\n"),
              channelData: {
                openclawPairingQr: { setupCode, expiresAtMs: payload.expiresAtMs },
              },
              sensitiveMedia: true,
            };
          }

          return {
            text: formatSetupReply(
              payload,
              authLabel,
              "Use the setup code below instead of a QR image.",
            ),
          };
        }
        const channel = ctx.channel;
        const target =
          normalizeOptionalString(ctx.senderId) ||
          normalizeOptionalString(ctx.from) ||
          normalizeOptionalString(ctx.to) ||
          "";
        const payload = await issueSetupPayload(setupRequest);

        if (channel === "telegram" && target) {
          try {
            const runtimeKeys = Object.keys(api.runtime);
            const channelKeys = Object.keys(api.runtime.channel);
            api.logger.debug?.(
              `device-pair: runtime keys=${runtimeKeys.join(",") || "none"} channel keys=${
                channelKeys.join(",") || "none"
              }`,
            );
            const adapter = await api.runtime.channel.outbound.loadAdapter("telegram");
            const send = adapter?.sendText;
            if (!send) {
              throw new Error(
                `telegram runtime unavailable (runtime keys: ${runtimeKeys.join(",")}; channel keys: ${channelKeys.join(
                  ",",
                )})`,
              );
            }
            await send({
              cfg: api.config,
              to: target,
              text: formatSetupInstructions(payload.expiresAtMs),
              ...(ctx.messageThreadId != null ? { threadId: ctx.messageThreadId } : {}),
              ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
            });
            api.logger.info?.(
              `device-pair: telegram split send ok target=${target} account=${ctx.accountId ?? "none"} thread=${
                ctx.messageThreadId ?? "none"
              }`,
            );
            return { text: encodeSetupCode(payload) };
          } catch (err) {
            api.logger.warn?.(
              `device-pair: telegram split send failed, falling back to single message (${(err as Error)?.message ?? err})`,
            );
          }
        }
        return {
          text: formatSetupReply(payload, authLabel),
        };
      },
    });
  },
});
