import {
  normalizeLowercaseStringOrEmpty,
  normalizeStringifiedOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import type {
  ChannelsPairingCliListResult,
  ChannelsPairingCodeApproveResult,
} from "../../packages/gateway-protocol/src/schema/channel-pairing.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  getTerminalTableWidth,
  renderTerminalSafeTable,
} from "../../packages/terminal-core/src/table.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { normalizeChannelId } from "../channels/plugins/index.js";
import { listPairingChannels, notifyPairingApproved } from "../channels/plugins/pairing.js";
import { hasConfiguredCommandOwners } from "../commands/doctor-command-owner.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { bootstrapCommandOwnerFromPairing } from "../pairing/command-owner.js";
import { resolvePairingIdLabel } from "../pairing/pairing-labels.js";
import { approveChannelPairingCode, listChannelPairingRequests } from "../pairing/pairing-store.js";
import type { PairingChannel } from "../pairing/pairing-store.types.js";
import { defaultRuntime } from "../runtime.js";
import { resolveCommandConfigWithSecrets } from "./command-config-resolution.js";
import { formatCliCommand } from "./command-format.js";
import { getScopedChannelsCommandSecretTargets } from "./command-secret-targets.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { formatDocsHelp } from "./help-format.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";

/** Parse channel, allowing extension channels not in core registry. */
function parseChannel(raw: unknown, channels: PairingChannel[]): PairingChannel {
  const value = normalizeLowercaseStringOrEmpty(normalizeStringifiedOptionalString(raw) ?? "");
  if (!value) {
    throwExpectedCliError(
      `Missing channel. Use ${formatCliCommand("openclaw pairing list --channel <channel>")}.`,
    );
  }

  const normalized = normalizeChannelId(value);
  if (normalized) {
    if (!channels.includes(normalized)) {
      throwExpectedCliError(
        `Channel "${normalized}" does not support pairing. Supported pairing channels: ${channels.join(", ") || "none"}.`,
      );
    }
    return normalized;
  }

  // Allow extension channels: validate format but don't require registry
  if (/^[a-z][a-z0-9_-]{0,63}$/.test(value)) {
    return value as PairingChannel;
  }
  return throwExpectedCliError(
    `Invalid channel "${value}". Use lowercase letters, numbers, "_" or "-", for example "telegram".`,
  );
}

function resolveAccountId(raw: unknown): string | undefined {
  const accountId = normalizeStringifiedOptionalString(raw);
  // Omission intentionally leaves pairing unscoped; an explicit blank must not
  // silently remove the account restriction.
  if (raw !== undefined && !accountId) {
    throwExpectedCliError("--account must not be blank");
  }
  return accountId;
}

export function registerPairingCli(program: Command) {
  const channels = listPairingChannels();
  // Avoid rendering a bare "()" enum when no channels are configured.
  const channelHint = channels.length > 0 ? channels.join(", ") : "none configured";
  const pairing = program
    .command("pairing")
    .description("Secure DM pairing (approve inbound requests)")
    .addHelpText("after", () => formatDocsHelp("/cli/pairing"));

  pairing
    .command("list")
    .description("List pending pairing requests")
    .option("--channel <channel>", `Channel (${channelHint})`)
    .option("--account <accountId>", "Account id (for multi-account channels)")
    .argument("[channel]", `Channel (${channelHint})`)
    .option("--json", "Print JSON", false)
    .action(async (channelArg, opts) => {
      const channelRaw = opts.channel ?? channelArg ?? (channels.length === 1 ? channels[0] : "");
      if (!channelRaw) {
        if (channels.length === 0) {
          // `pairing` is chat DM only; TUI/device approvals live under `openclaw devices`.
          throwExpectedCliError(
            `No chat DM pairing channels are configured. To approve a TUI or device request, ` +
              `use ${formatCliCommand("openclaw devices approve")} instead.`,
          );
        }
        throwExpectedCliError(`Channel required (expected one of: ${channelHint}).`);
      }
      const channel = parseChannel(channelRaw, channels);
      if (opts.channel && channelArg) {
        const positionalChannel = parseChannel(channelArg, channels);
        if (channel !== positionalChannel) {
          throwExpectedCliError(
            `Conflicting pairing channels: "${channel}" and "${positionalChannel}". ` +
              `Pass the channel either positionally or with --channel.`,
          );
        }
      }
      const accountId = resolveAccountId(opts.account);
      const requests = await runWithLocalStateOwner<ChannelsPairingCliListResult>({
        method: "channels.pairing.list",
        params: { channel, format: "cli", ...(accountId ? { accountId } : {}) },
        target: `${channel} pairing requests`,
        requiredCapabilities: [GATEWAY_SERVER_CAPS.CHANNELS_PAIRING_LIST_OWNER],
        runLocal: async ({ env, assertCurrent }) =>
          await listChannelPairingRequests(channel, env, accountId, assertCurrent),
      });
      if (opts.json) {
        defaultRuntime.writeJson({ channel, requests });
        return;
      }
      if (requests.length === 0) {
        defaultRuntime.log(theme.muted(terminalText`No pending ${channel} pairing requests.`));
        return;
      }
      const idLabel = resolvePairingIdLabel(channel);
      const tableWidth = getTerminalTableWidth();
      defaultRuntime.log(
        `${theme.heading("Pairing requests")} ${theme.muted(`(${requests.length})`)}`,
      );
      defaultRuntime.log(
        renderTerminalSafeTable({
          width: tableWidth,
          columns: [
            { key: "Code", header: "Code", minWidth: 10 },
            { key: "ID", header: terminalText`${idLabel}`, minWidth: 12, flex: true },
            { key: "Meta", header: "Meta", minWidth: 8, flex: true },
            { key: "Requested", header: "Requested", minWidth: 12 },
          ],
          rows: requests.map((r) => ({
            Code: r.code,
            ID: r.meta?.senderId ?? r.id,
            Meta: r.meta ? JSON.stringify(r.meta) : "",
            Requested: r.createdAt,
          })),
        }).trimEnd(),
      );
    });

  pairing
    .command("approve")
    .description("Approve a pairing code and allow that sender")
    .option("--channel <channel>", `Channel (${channelHint})`)
    .option("--account <accountId>", "Account id (for multi-account channels)")
    .argument("<codeOrChannel>", "Pairing code (or channel when using 2 args)")
    .argument("[code]", "Pairing code (when channel is passed as the 1st arg)")
    .option("--notify", "Notify the requester on the same channel", false)
    .option("--owner", "Also set the first command owner if none is configured", false)
    .action(async (codeOrChannel, code, opts) => {
      const defaultChannel = channels.length === 1 ? channels[0] : "";
      const usingPositionalChannel = !opts.channel && code != null;
      const channelRaw = opts.channel || (usingPositionalChannel ? codeOrChannel : defaultChannel);
      const resolvedCode = usingPositionalChannel ? code : codeOrChannel;
      if (!channelRaw || !resolvedCode) {
        throwExpectedCliError(
          `Usage: ${formatCliCommand("openclaw pairing approve <channel> <code>")} (or: ${formatCliCommand("openclaw pairing approve --channel <channel> <code>")})`,
        );
      }
      if (opts.channel && code != null) {
        throwExpectedCliError(
          `Too many arguments. Use: ${formatCliCommand("openclaw pairing approve --channel <channel> <code>")}`,
        );
      }
      const channel = parseChannel(channelRaw, channels);
      const accountId = resolveAccountId(opts.account);
      const params = { channel, code: String(resolvedCode), ...(accountId ? { accountId } : {}) };
      const approved = await runWithLocalStateOwner<ChannelsPairingCodeApproveResult>({
        method: "channels.pairing.approve",
        params,
        target: `${channel} pairing request`,
        recoveryCommand: `openclaw pairing list --channel ${channel}`,
        requiredCapabilities: [GATEWAY_SERVER_CAPS.CHANNELS_PAIRING_APPROVE_OWNER],
        runLocal: async ({ env, assertCurrent }) =>
          await approveChannelPairingCode({ ...params, env, assertCurrent }),
      });
      if (!approved) {
        throwExpectedCliError(
          `No pending pairing request found for code "${String(resolvedCode)}". Run ${formatCliCommand(`openclaw pairing list --channel ${channel}`)} to list pending requests.`,
        );
      }

      defaultRuntime.log(
        `${theme.success("Approved")} ${theme.muted(terminalText`${channel}`)} sender ${theme.command(terminalText`${approved.entry.meta?.senderId ?? approved.id}`)}.`,
      );
      if (opts.owner) {
        const ownerBootstrap = await bootstrapCommandOwnerFromPairing({
          channel,
          accountId: approved.entry.meta?.accountId ?? accountId,
          id: approved.id,
        });
        if (ownerBootstrap.status === "configured") {
          defaultRuntime.log(
            `${theme.success("Command owner configured")} ${theme.command(terminalText`${ownerBootstrap.ownerEntry}`)} ${theme.muted("(commands.ownerAllowFrom was empty).")}`,
          );
        } else if (ownerBootstrap.status === "already-configured") {
          defaultRuntime.log(
            terminalText`No command owner added because one is already configured. ${ownerBootstrap.hint}`,
          );
        }
      } else if (!hasConfiguredCommandOwners(await captureRuntimeConfigAsyncReader()())) {
        defaultRuntime.log(
          "Sender is not a command owner. Use --owner when approving to also set the first command owner.",
        );
      }

      if (!opts.notify) {
        return;
      }
      const approvedAccountId =
        accountId || normalizeStringifiedOptionalString(approved.entry?.meta?.accountId);
      try {
        // The notice is sent from this process, so resolve the channel's SecretRefs (a store-held
        // bot token) first, as `openclaw message send` does.
        const config = await captureRuntimeConfigAsyncReader()();
        const secretTargets = getScopedChannelsCommandSecretTargets({
          config,
          channel,
          accountId: approvedAccountId,
        });
        const { effectiveConfig } = await resolveCommandConfigWithSecrets({
          config,
          commandName: "pairing approve",
          targetIds: secretTargets.targetIds,
          ...(secretTargets.allowedPaths ? { allowedPaths: secretTargets.allowedPaths } : {}),
          runtime: defaultRuntime,
        });
        await notifyPairingApproved({
          channelId: channel,
          id: approved.id,
          cfg: effectiveConfig,
          ...(approvedAccountId ? { accountId: approvedAccountId } : {}),
          ...(approved.entry.meta ? { meta: approved.entry.meta } : {}),
        });
      } catch (err) {
        defaultRuntime.log(theme.warn(terminalText`Failed to notify requester: ${String(err)}`));
      }
    });
}
