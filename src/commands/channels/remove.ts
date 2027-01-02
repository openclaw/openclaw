import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import {
  AgentSelectionRequiredError,
  tryResolveAmbientOwnerAgentId,
} from "../../agents/agent-scope-config.js";
import { applyChannelAccountRemoval } from "../../channels/plugins/account-config-mutation.js";
import { getChannelPlugin, normalizeChannelId } from "../../channels/plugins/index.js";
import { listReadOnlyChannelPluginsForConfigAsync } from "../../channels/plugins/read-only.js";
import { formatCliCommand, formatRecoveryCommand } from "../../cli/command-format.js";
import {
  formatChannelPluginNotInstalledMessage,
  formatUnknownChannelMessage,
  formatUnsupportedChannelActionMessage,
} from "../../cli/error-format.js";
import { throwExpectedCliError } from "../../cli/expected-cli-error.js";
import { isTerminalInteractive } from "../../cli/terminal-interactivity.js";
import { assertConfigWriteAllowedInCurrentMode } from "../../config/config-write-guard.js";
import { readConfigFileSnapshotForWrite, type OpenClawConfig } from "../../config/config.js";
import { assertBaseHashMatches } from "../../config/mutate.snapshot.js";
import { callGateway } from "../../gateway/call.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { DEFAULT_ACCOUNT_ID, normalizeOptionalAccountId } from "../../routing/session-key.js";
import { defaultRuntime, type RuntimeEnv } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import { createClackPrompter } from "../../wizard/clack-prompter.js";
import { resolveChannelSetupOwner } from "../channel-setup/owner.js";
import { withCommandPluginMetadata } from "../config-validation.js";
import { parseAccountSelector } from "./account-selector.js";
import { persistChannelPluginConfig } from "./plugin-config-persistence.js";
import { channelLabel } from "./runtime-label.js";
import { type ChatChannel, requireValidConfigForWrite } from "./shared.js";

function resolveRemovalAccountId(account: string | undefined): string {
  if (account === undefined) {
    return DEFAULT_ACCOUNT_ID;
  }
  const accountId = normalizeOptionalAccountId(parseAccountSelector(account));
  if (!accountId) {
    throwExpectedCliError(
      `Invalid --account. Use an account ID from ${formatCliCommand("openclaw channels list --json")}.`,
    );
  }
  return accountId;
}

export async function channelsRemoveCommand(
  opts: {
    agent?: string;
    channel?: string;
    account?: string;
    delete?: boolean;
  },
  runtime: RuntimeEnv = defaultRuntime,
  params?: { hasFlags?: boolean },
) {
  const signal = getAsyncWorkSignal();
  signal?.throwIfAborted();
  const selectedAccountId = resolveRemovalAccountId(opts.account);
  const writeSnapshot = await requireValidConfigForWrite(runtime);
  if (!writeSnapshot) {
    return;
  }
  assertConfigWriteAllowedInCurrentMode({ configPath: writeSnapshot.snapshot.path });
  return withCommandPluginMetadata(
    {
      config: writeSnapshot.snapshot.sourceConfig,
      snapshot: writeSnapshot.writeOptions.basePluginMetadataSnapshot,
    },
    async () => {
      const cfg: OpenClawConfig = writeSnapshot.snapshot.sourceConfig;

      const useWizard = params?.hasFlags === false;
      const prompter = useWizard ? createClackPrompter() : null;
      const rawChannel = normalizeOptionalString(opts.channel) ?? "";
      let lookupChannel = rawChannel;
      let channel: ChatChannel | null = normalizeChannelId(rawChannel);
      let accountId = selectedAccountId;
      const deleteConfig = Boolean(opts.delete);

      const buildNonTtyRetry = () => {
        const ambientOwner = tryResolveAmbientOwnerAgentId(cfg);
        const agentSupplied = opts.agent !== undefined;
        const requestedAgent = normalizeOptionalString(opts.agent);
        let agentFlag: string;
        let ownerHint: string;
        let retryAgentId: string | undefined;
        try {
          retryAgentId = resolveChannelSetupOwner(cfg, opts.agent).agentId;
          agentFlag = agentSupplied ? ` --agent ${retryAgentId}` : "";
          ownerHint = "";
        } catch (error) {
          retryAgentId = undefined;
          agentFlag = " --agent <id>";
          if (error instanceof AgentSelectionRequiredError) {
            ownerHint = ` This profile has several explicit agents and no system agent, so replace <id> with one from ${formatRecoveryCommand("openclaw agents list")}.`;
          } else if (agentSupplied && !requestedAgent) {
            ownerHint = ` --agent must not be blank; replace <id> with one from ${formatRecoveryCommand("openclaw agents list")}.`;
          } else {
            ownerHint = ` "${sanitizeTerminalText(requestedAgent ?? "")}" is not a configured agent, so replace <id> with one from ${formatRecoveryCommand("openclaw agents list")}.`;
          }
        }
        const listScopeHint =
          retryAgentId === undefined || ambientOwner === undefined || ambientOwner !== retryAgentId
            ? ` (it can omit channels that are installed only in another agent's workspace)`
            : "";
        return { agentFlag, ownerHint, listScopeHint };
      };

      if (useWizard && prompter) {
        if (!isTerminalInteractive()) {
          const { agentFlag, ownerHint, listScopeHint } = buildNonTtyRetry();
          runtime.error(
            `Removing a channel account interactively requires a TTY. Run ${formatRecoveryCommand("openclaw channels list")}${listScopeHint} to find the channel and account, then re-run ${formatRecoveryCommand(`openclaw channels remove${agentFlag} --channel <id> --account <id>`)} from an interactive terminal to disable it, or add ${formatCliCommand("--delete")} to remove its config instead.${ownerHint}`,
          );
          runtime.exit(1);
          return;
        }
        await prompter.intro("Remove channel account");
        const readOnlyPlugins = await listReadOnlyChannelPluginsForConfigAsync(cfg, {
          includeSetupFallbackPlugins: true,
        });
        const inspect = `Run ${formatRecoveryCommand("openclaw channels list")} to check this profile.`;
        if (readOnlyPlugins.length === 0) {
          await prompter.outro(`No channels available to remove. ${inspect}`);
          return;
        }
        const selectedChannel = await prompter.select({
          message: "Channel",
          options: readOnlyPlugins.map((plugin) => ({
            value: plugin.id,
            label: plugin.meta.label,
          })),
        });
        channel = selectedChannel;
        lookupChannel = selectedChannel;

        const readOnlyPlugin =
          readOnlyPlugins.find((plugin) => plugin.id === selectedChannel) ??
          getChannelPlugin(selectedChannel);
        const ids = readOnlyPlugin?.config.listAccountIds(cfg) ?? [];
        if (ids.length === 0) {
          await prompter.outro(`No accounts available to remove for this channel. ${inspect}`);
          return;
        }
        accountId = resolveRemovalAccountId(
          await prompter.select({
            message: "Account",
            options: ids.map((id) => ({
              value: id,
              label: id === DEFAULT_ACCOUNT_ID ? "default (primary)" : id,
            })),
            initialValue: ids[0] ?? DEFAULT_ACCOUNT_ID,
          }),
        );
      } else if (!rawChannel) {
        runtime.error(
          `Missing channel. Use ${formatCliCommand("openclaw channels remove --channel <name>")} or run ${formatCliCommand("openclaw channels status")} to inspect configured channels.`,
        );
        runtime.exit(1);
        return;
      }

      const shouldResolveInstallablePlugin = Boolean(lookupChannel || channel);
      const resolvedPluginState = shouldResolveInstallablePlugin
        ? await (async () => {
            const { resolveInstallableChannelPlugin } =
              await import("../channel-setup/channel-plugin-resolution.js");
            return await resolveInstallableChannelPlugin({
              cfg,
              runtime,
              agentId: opts.agent,
              rawChannel: lookupChannel,
              allowInstall: false,
            });
          })()
        : null;
      const resolvedChannel = resolvedPluginState?.channelId ?? channel;
      if (!resolvedChannel) {
        runtime.error(formatUnknownChannelMessage({ channel: rawChannel }));
        runtime.exit(1);
        return;
      }
      const plugin = resolvedPluginState?.plugin ?? getChannelPlugin(resolvedChannel);
      if (!plugin) {
        runtime.error(
          resolvedPluginState?.catalogEntry
            ? formatChannelPluginNotInstalledMessage({ id: resolvedPluginState.catalogEntry.id })
            : formatUnknownChannelMessage({ channel: resolvedChannel }),
        );
        runtime.exit(1);
        return;
      }
      if (useWizard || !deleteConfig) {
        if (!useWizard && !isTerminalInteractive()) {
          const agentFlag = opts.agent ? ` --agent ${opts.agent}` : "";
          runtime.error(
            `Disabling ${channelLabel(resolvedChannel)} account "${accountId}" needs a TTY to confirm. Re-run ${formatRecoveryCommand(`openclaw channels remove${agentFlag} --channel ${resolvedChannel} --account ${accountId}`)} from an interactive terminal to disable it, or add ${formatCliCommand("--delete")} to remove its config non-interactively.`,
          );
          runtime.exit(1);
          return;
        }
        const confirm = prompter ?? createClackPrompter();
        const ok = await confirm.confirm({
          message: `Disable ${channelLabel(resolvedChannel)} account "${accountId}"? (keeps config)`,
          initialValue: true,
        });
        if (!ok) {
          await prompter?.outro("Cancelled.");
          return;
        }
      }
      const removal = await applyChannelAccountRemoval({
        cfg,
        plugin,
        accountId,
        action: deleteConfig ? "delete" : "disable",
        runtime,
        beforeRemoval: async () => {
          const latest = await readConfigFileSnapshotForWrite();
          signal?.throwIfAborted();
          assertBaseHashMatches(latest.snapshot, writeSnapshot.snapshot.hash);
          const shouldStopRuntime = Boolean(
            plugin.gateway?.startAccount || plugin.gateway?.logoutAccount,
          );
          if (!shouldStopRuntime) {
            return;
          }
          try {
            await callGateway({
              config: cfg,
              method: "channels.stop",
              params: {
                channel: resolvedChannel,
                accountId,
              },
              mode: GATEWAY_CLIENT_MODES.BACKEND,
              clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
              deviceIdentity: null,
              signal,
            });
          } catch (error) {
            signal?.throwIfAborted();
            runtime.log(
              `Could not stop running ${channelLabel(resolvedChannel)} account "${accountId}" before removing it: ${formatErrorMessage(error)}`,
            );
          }
          signal?.throwIfAborted();
        },
      });
      if (!removal.ok) {
        runtime.error(
          removal.error.kind !== "unsupported-action"
            ? (() => {
                const kind = removal.error.kind;
                const requestedAccount = useWizard
                  ? accountId
                  : normalizeOptionalString(opts.account);
                const accountIds = removal.error.accountIds;
                const label = channelLabel(resolvedChannel);
                const inspect = `Run ${formatCliCommand(`openclaw channels status --channel ${resolvedChannel}`)} to inspect configured accounts.`;
                const known = accountIds.length ? ` Known accounts: ${accountIds.join(", ")}.` : "";
                if (kind === "nothing-to-remove") {
                  return `${label} account "${accountId}" has no configuration to delete.${known} ${inspect}`;
                }
                if (!requestedAccount) {
                  return `${label} has no ${DEFAULT_ACCOUNT_ID} account to remove.${known} Name an account with ${formatCliCommand("--account <id>")}. ${inspect}`;
                }
                return `${label} has no account "${requestedAccount}" to remove.${known} ${inspect}`;
              })()
            : removal.error.action === "delete"
              ? `${formatUnsupportedChannelActionMessage({ channel: resolvedChannel, action: "delete" })} Use ${formatCliCommand("openclaw channels remove --channel " + resolvedChannel)} to disable it without deleting config.`
              : `${formatUnsupportedChannelActionMessage({ channel: resolvedChannel, action: "disable" })} Use ${formatCliCommand("openclaw channels remove --channel " + resolvedChannel + " --delete")} only if you want to remove config.`,
        );
        runtime.exit(1);
        return;
      }
      await persistChannelPluginConfig({
        cfg: removal.value.nextConfig,
        pluginInstalled: false,
        writeOptions: deleteConfig
          ? { ...writeSnapshot.writeOptions, allowConfigSizeDrop: true }
          : writeSnapshot.writeOptions,
        baseHash: writeSnapshot.snapshot.hash,
        runtime,
      });
      const message = deleteConfig
        ? `Deleted ${channelLabel(resolvedChannel)} account "${accountId}".`
        : `Disabled ${channelLabel(resolvedChannel)} account "${accountId}".`;
      if (useWizard && prompter) {
        await prompter.outro(message);
      } else {
        runtime.log(message);
      }
    },
  );
}
