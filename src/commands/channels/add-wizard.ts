import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  AgentSelectionRequiredError,
  listAgentIds,
  resolveConfiguredAgentId,
  tryResolveAgentOperationAgentId,
} from "../../agents/agent-scope-config.js";
import { inspectChannelAccount } from "../../channels/account-inspection.js";
import {
  describeChannelAccount,
  resolveChannelAccount,
} from "../../channels/account-resolution.js";
import { hasConfiguredUnavailableCredentialStatus } from "../../channels/account-snapshot-fields.js";
import { getChannelPlugin, getLoadedChannelPlugin } from "../../channels/plugins/index.js";
import { resolveChannelSetupExecutionAdapter } from "../../channels/plugins/setup-contract.js";
import type { ChannelSetupPlugin } from "../../channels/plugins/setup-wizard-types.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import { formatUnknownChannelMessage } from "../../cli/error-format.js";
import { readConfigFileSnapshotForWrite, type OpenClawConfig } from "../../config/config.js";
import { readCurrentConfigForPolicyCheckAsync } from "../../config/io.runtime.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
} from "../../config/runtime-write-application.js";
import { buildGatewayConnectionDetailsWithResolvers } from "../../gateway/connection-details.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { captureGatewayRootWorkAdmissionContinuationScope } from "../../process/gateway-work-admission.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../../routing/session-key.js";
import type { RuntimeEnv } from "../../runtime.js";
import { UserChannelIdentityConflictError } from "../../state/user-channel-identities.js";
import { changeCanonicalUserChannelIdentity } from "../../state/user-channel-identity-operations.js";
import type { UserChannelIdentity } from "../../state/user-profiles.types.js";
import type { WizardPrompter } from "../../wizard/prompts.js";
import { describeBinding } from "../agents.binding-format.js";
import { applyAgentBindings } from "../agents.bindings.js";
import { resolveChannelSetupOwner } from "../channel-setup/owner.js";
import { withCommandPluginMetadata } from "../config-validation.js";
import type { ChannelChoice } from "../onboard-types.js";
import { persistChannelPluginConfig } from "./plugin-config-persistence.js";

type InitialWizardChannelTarget =
  | { kind: "omitted" }
  | { kind: "resolved"; channel: ChannelChoice }
  | { kind: "unresolved"; message: string };

type ChannelSetupAgentChoice = { agentId: string };

function unresolvedInitialWizardChannelTarget(channel: string): InitialWizardChannelTarget {
  return { kind: "unresolved", message: formatUnknownChannelMessage({ channel }) };
}

export async function selectChannelSetupOwner(
  writeSnapshot: Awaited<ReturnType<typeof readConfigFileSnapshotForWrite>>,
  prompter: WizardPrompter,
  requestedAgentId?: string,
): Promise<ReturnType<typeof resolveChannelSetupOwner>> {
  const cfg = writeSnapshot.snapshot.sourceConfig;
  try {
    return resolveChannelSetupOwner(cfg, requestedAgentId);
  } catch (error) {
    if (!(error instanceof AgentSelectionRequiredError)) {
      throw error;
    }
  }
  const selectedAgent: unknown = await prompter.select<ChannelSetupAgentChoice>({
    message: "Set up channels for agent",
    options: listAgentIds(cfg).map((agentId) => ({ value: { agentId }, label: agentId })),
  });
  if (!isRecord(selectedAgent) || typeof selectedAgent.agentId !== "string") {
    throw new Error("Invalid channel setup owner selection");
  }
  writeSnapshot.writeOptions.assertConfigPathForWrite?.();
  const currentConfig = await readCurrentConfigForPolicyCheckAsync({
    configPath: writeSnapshot.snapshot.path,
    env: process.env,
  });
  writeSnapshot.writeOptions.assertConfigPathForWrite?.();
  const agentId = resolveConfiguredAgentId(currentConfig, selectedAgent.agentId);
  return resolveChannelSetupOwner(currentConfig, agentId);
}

export async function resolveInitialWizardChannelTarget(
  raw: string | undefined,
  cfg: OpenClawConfig,
  workspaceDir?: string,
): Promise<InitialWizardChannelTarget> {
  if (raw === undefined) {
    return { kind: "omitted" };
  }
  const normalized = normalizeOptionalLowercaseString(raw);
  if (!normalized) {
    return unresolvedInitialWizardChannelTarget("");
  }
  const [{ listActiveChannelSetupPlugins }, { resolveChannelSetupEntries }] = await Promise.all([
    import("../../channels/plugins/setup-registry.js"),
    import("../channel-setup/discovery.js"),
  ]);
  const resolved = resolveChannelSetupEntries({
    cfg,
    installedPlugins: listActiveChannelSetupPlugins(),
    workspaceDir: workspaceDir ?? resolveChannelSetupOwner(cfg).workspaceDir,
  });
  const matchedEntry =
    resolved.entries.find(
      (candidate) => normalizeOptionalLowercaseString(candidate.id) === normalized,
    ) ??
    resolved.entries.find((candidate) =>
      (candidate.meta.aliases ?? []).some(
        (alias) => normalizeOptionalLowercaseString(alias) === normalized,
      ),
    );
  return matchedEntry
    ? { kind: "resolved", channel: matchedEntry.id }
    : unresolvedInitialWizardChannelTarget(raw.trim());
}

type ChannelsAddWizardFlowParams = {
  writeSnapshot: Awaited<ReturnType<typeof readConfigFileSnapshotForWrite>>;
  agentId?: string;
  workspaceDir?: string;
  runtime: RuntimeEnv;
  prompter: WizardPrompter;
  initialChannel?: ChannelChoice;
  beforePersistentEffect?: () => Promise<void>;
  assertPersistentEffectCurrent?: () => void;
  deferDeviceLinkToClient?: boolean;
  onConfigured?: (accounts: Array<{ channel: string; accountId: string }>) => void;
  operatorProfile?: ChannelSetupOperatorProfile;
};

export type ChannelSetupOperatorProfile = { profileId: string; label: string };

async function linkOperatorAccount(
  profile: ChannelSetupOperatorProfile,
  identity: UserChannelIdentity,
  prompter: WizardPrompter,
) {
  const account = `${identity.channelId}:${identity.senderId}`;
  try {
    await changeCanonicalUserChannelIdentity("link", profile.profileId, identity);
    await prompter.note(`Linked ${account} to ${profile.label}.`, "Profile link");
  } catch (error) {
    await prompter.note(
      error instanceof UserChannelIdentityConflictError
        ? `${account} is already linked to another profile. Unlink it from that profile first.`
        : `Could not link ${account} to ${profile.label}: ${formatErrorMessage(error)}`,
      "Profile link",
    );
  }
}

type SetupGatewayTarget =
  | { local: true }
  | { local: false; override: boolean; problem?: readonly string[]; refused?: true };

function resolveSetupGatewayTarget(cfg: OpenClawConfig): SetupGatewayTarget {
  const override = Boolean(process.env.OPENCLAW_GATEWAY_URL?.trim());
  try {
    const details = buildGatewayConnectionDetailsWithResolvers({ config: cfg });
    if (details.remoteFallbackNote) {
      return {
        local: false,
        override,
        problem: [
          "gateway.mode is remote, but gateway.remote.url is not set. To use this computer's Gateway, switch gateway.mode to local, then run:",
          formatRecoveryCommand("openclaw channels status --probe"),
        ],
      };
    }
    return details.urlSource === "local loopback" ? { local: true } : { local: false, override };
  } catch {
    return {
      local: false,
      override,
      refused: true,
      problem: [
        `This CLI could not use the Gateway address in ${override ? "OPENCLAW_GATEWAY_URL" : "gateway.remote.url"}. Correct it first; see https://docs.openclaw.ai/gateway/remote.`,
      ],
    };
  }
}

const SEPARATE_SETTINGS_CHECK = [
  "If that Gateway reads separate settings, set up the channel where it runs, then check it there, using the same --profile or --container as that Gateway:",
  "openclaw channels status --probe",
];

function formatSetupGatewayCheck(target: SetupGatewayTarget): string {
  const localProbe = formatRecoveryCommand("openclaw channels status --probe");
  if (target.local) {
    return [
      "If the Gateway this CLI reaches reads the settings you just saved, check the channel from here:",
      localProbe,
      ...SEPARATE_SETTINGS_CHECK,
    ].join("\n");
  }
  if (target.override) {
    return [
      ...(target.problem ?? []),
      target.refused
        ? "Once the address is corrected, if that Gateway reads the settings you just saved, check the channel from here. The check may need OPENCLAW_GATEWAY_TOKEN or OPENCLAW_GATEWAY_PASSWORD:"
        : "OPENCLAW_GATEWAY_URL is set, so this CLI uses that address. If that Gateway reads the settings you just saved, check the channel from here. The check may need OPENCLAW_GATEWAY_TOKEN or OPENCLAW_GATEWAY_PASSWORD:",
      localProbe,
      ...SEPARATE_SETTINGS_CHECK,
    ].join("\n");
  }
  return [
    ...(target.problem ?? []),
    "This CLI may reach a different Gateway, which reads its own settings. Set up the channel where that Gateway runs, then check it there, using the same --profile or --container as that Gateway:",
    "openclaw channels status --probe",
  ].join("\n");
}

export async function runChannelsAddWizardFlow(params: ChannelsAddWizardFlowParams): Promise<void> {
  const { writeSnapshot, runtime, prompter } = params;
  const { sourceConfig: cfg, hash: baseHash } = writeSnapshot.snapshot;
  const [{ buildAgentSummaries }, onboardChannels] = await Promise.all([
    import("../agents.config.js"),
    import("../../flows/channel-setup.js"),
  ]);
  const channelSetup = onboardChannels.createChannelSetupHooks({
    runtime,
    ...(params.beforePersistentEffect
      ? { beforePersistentEffect: params.beforePersistentEffect }
      : {}),
  });
  let selection: ChannelChoice[] = [];
  let operatorIdentity: UserChannelIdentity | undefined;
  const { operatorProfile } = params;
  const accountIds: Partial<Record<ChannelChoice, string>> = {};
  const resolvedPlugins = new Map<ChannelChoice, ChannelSetupPlugin>();
  const clientHosted = params.deferDeviceLinkToClient === true;
  if (!clientHosted) {
    await prompter.intro("Channel setup");
  }
  let nextConfig = await onboardChannels.setupChannels(cfg, runtime, prompter, {
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    ...(params.initialChannel
      ? { initialSelection: [params.initialChannel], finishAfterInitialSelection: true }
      : {}),
    allowDisable: false,
    allowIMessageInstall: true,
    allowSignalInstall: true,
    ...(params.beforePersistentEffect
      ? { beforePersistentEffect: params.beforePersistentEffect }
      : {}),
    ...(params.assertPersistentEffectCurrent
      ? { assertPersistentEffectCurrent: params.assertPersistentEffectCurrent }
      : {}),
    ...(params.deferDeviceLinkToClient ? { deferDeviceLinkToClient: true } : {}),
    onPostWriteHook: channelSetup.onPostWriteHook,
    promptAccountIds: true,
    deferStatusUntilSelection: true,
    skipStatusNote: true,
    onSelection: (value) => {
      selection = value;
    },
    onAccountId: (channel, accountId) => {
      accountIds[channel] = accountId;
    },
    onResolvedPlugin: (channel, plugin) => {
      resolvedPlugins.set(channel, plugin);
    },
    ...(operatorProfile
      ? {
          operatorProfile: {
            label: operatorProfile.label,
            onLink: (identity) => {
              operatorIdentity = identity;
            },
          },
        }
      : {}),
  });
  const commitWizardConfig = async (config: OpenClawConfig) => {
    const application =
      clientHosted && selection.includes("whatsapp")
        ? createRuntimeConfigWriteApplication(
            captureGatewayRootWorkAdmissionContinuationScope()?.run,
          )
        : undefined;
    const committed = await persistChannelPluginConfig({
      cfg: config,
      setup: {
        previousConfig: cfg,
        beforePersistentEffect: params.beforePersistentEffect,
        assertCurrent: () => {
          writeSnapshot.writeOptions.assertConfigPathForWrite?.();
          params.assertPersistentEffectCurrent?.();
        },
      },
      pluginInstalled: false,
      writeOptions: attachRuntimeConfigWriteApplication(writeSnapshot.writeOptions, application),
      baseHash,
      runtime,
    });
    await channelSetup.runPostWriteHooks(committed.path);
    if (application?.claimed && (await application.result) !== "applied") {
      throw new Error(
        "Your WhatsApp settings were saved but aren’t active. Restart the Gateway, then try again.",
      );
    }
  };
  if (selection.length === 0) {
    if (nextConfig !== cfg) {
      await commitWizardConfig(nextConfig);
      if (!clientHosted) {
        await prompter.outro("Channels updated.");
      }
      return;
    }
    if (!clientHosted) {
      await prompter.outro("No channel changes made.");
    }
    return;
  }

  const usesTargetedDefaults =
    params.initialChannel !== undefined &&
    selection.length === 1 &&
    selection[0] === params.initialChannel;
  const wantsNames = usesTargetedDefaults
    ? false
    : await prompter.confirm({
        message: "Name these channel accounts now? (optional)",
        initialValue: false,
      });
  if (wantsNames) {
    await withCommandPluginMetadata(
      { config: nextConfig, workspaceDir: params.workspaceDir },
      async () => {
        for (const channel of selection) {
          const accountId = accountIds[channel] ?? DEFAULT_ACCOUNT_ID;
          const plugin = resolvedPlugins.get(channel) ?? getLoadedChannelPlugin(channel);
          let existingName: string | undefined;
          if (plugin) {
            const inspected = await inspectChannelAccount({ plugin, cfg: nextConfig, accountId });
            if (isRecord(inspected) && typeof inspected.name === "string") {
              existingName = inspected.name;
            } else if (!hasConfiguredUnavailableCredentialStatus(inspected)) {
              const account = await resolveChannelAccount({ plugin, cfg: nextConfig, accountId });
              const snapshot = await describeChannelAccount({ plugin, account, cfg: nextConfig });
              existingName = snapshot?.name ?? (account as { name?: string } | undefined)?.name;
            }
          }
          const name = await prompter.text({
            message: `${channel} display name for account "${accountId}"`,
            initialValue: existingName,
          });
          if (name?.trim()) {
            const namingPlugin = plugin ?? getChannelPlugin(channel);
            const apply = namingPlugin
              ? resolveChannelSetupExecutionAdapter(namingPlugin)?.applyAccountName
              : undefined;
            if (apply) {
              nextConfig = apply({
                cfg: nextConfig,
                accountId: normalizeAccountId(accountId),
                name,
              });
            }
          }
        }
      },
    );
  }

  const bindTargets = selection.flatMap((channel) => {
    const accountId = accountIds[channel]?.trim();
    return accountId ? [{ channel, accountId }] : [];
  });
  if (bindTargets.length > 0) {
    const agentSummaries = await buildAgentSummaries(nextConfig);
    const bindNow =
      usesTargetedDefaults && agentSummaries.length <= 1
        ? false
        : usesTargetedDefaults
          ? true
          : await prompter.confirm({
              message: "Route these channel accounts to agents now?",
              initialValue: true,
            });
    if (bindNow) {
      const owner = tryResolveAgentOperationAgentId(nextConfig);
      const defaultAgentId =
        owner === undefined ? undefined : resolveConfiguredAgentId(nextConfig, owner);
      const clientTargetAgentId =
        clientHosted && usesTargetedDefaults ? (params.agentId ?? defaultAgentId) : undefined;
      for (const target of bindTargets) {
        const targetAgentId =
          clientTargetAgentId ??
          (await prompter.select({
            message: `Send ${target.channel}/${target.accountId} messages to agent`,
            options: agentSummaries.map((agent) => ({
              value: agent.id,
              label: agent.isDefault ? `${agent.id} (default)` : agent.id,
            })),
            initialValue: params.agentId ?? defaultAgentId,
          }));
        const bindingResult = applyAgentBindings(nextConfig, [
          {
            agentId: targetAgentId,
            match: { channel: target.channel, accountId: target.accountId },
          },
        ]);
        nextConfig = bindingResult.config;
        if (
          clientTargetAgentId === undefined &&
          (bindingResult.added.length > 0 || bindingResult.updated.length > 0)
        ) {
          await prompter.note(
            [
              ...bindingResult.added.map((binding) => `Added: ${describeBinding(binding)}`),
              ...bindingResult.updated.map((binding) => `Updated: ${describeBinding(binding)}`),
            ].join("\n"),
            "Routing bindings",
          );
        }
        if (bindingResult.conflicts.length > 0) {
          await prompter.note(
            [
              "Skipped bindings already claimed by another agent:",
              ...bindingResult.conflicts.map(
                (conflict) =>
                  `- ${describeBinding(conflict.binding)} (agent=${conflict.existingAgentId})`,
              ),
            ].join("\n"),
            "Routing bindings",
          );
        }
      }
    }
  }

  await commitWizardConfig(nextConfig);
  if (operatorProfile && operatorIdentity) {
    await linkOperatorAccount(operatorProfile, operatorIdentity, prompter);
  }
  params.onConfigured?.(
    selection.map((channel) => ({
      channel,
      accountId: accountIds[channel] ?? DEFAULT_ACCOUNT_ID,
    })),
  );
  if (!clientHosted) {
    const target = resolveSetupGatewayTarget(nextConfig);
    const check = formatSetupGatewayCheck(target);
    if (prompter.plain) {
      await prompter.plain(check);
    } else {
      runtime.log(check);
    }
    await prompter.outro(
      target.local ? "Channel settings saved." : "Channel settings saved on this computer.",
    );
  }
}

export async function runChannelsSetupWizard(
  opts: {
    channel?: string;
    onConfigured?: (accounts: Array<{ channel: string; accountId: string }>) => void;
    beforePersistentEffect?: () => Promise<void>;
    assertPersistentEffectCurrent?: () => void;
    operatorProfile?: ChannelSetupOperatorProfile;
  },
  runtime: RuntimeEnv,
  prompter: WizardPrompter,
): Promise<void> {
  const writeSnapshot = await readConfigFileSnapshotForWrite();
  const { snapshot } = writeSnapshot;
  if (snapshot.exists && !snapshot.valid) {
    throw new Error(
      "OpenClaw config is invalid; run `openclaw doctor --fix`, then retry channel setup.",
    );
  }
  const cfg = snapshot.sourceConfig;
  const { agentId, workspaceDir } = await selectChannelSetupOwner(writeSnapshot, prompter);
  const target = await resolveInitialWizardChannelTarget(opts.channel, cfg, workspaceDir);
  if (target.kind === "unresolved") {
    throw new Error(target.message);
  }
  await runChannelsAddWizardFlow({
    writeSnapshot,
    agentId,
    runtime,
    prompter,
    workspaceDir,
    ...(target.kind === "resolved" ? { initialChannel: target.channel } : {}),
    deferDeviceLinkToClient: true,
    ...(opts.onConfigured ? { onConfigured: opts.onConfigured } : {}),
    ...(opts.beforePersistentEffect ? { beforePersistentEffect: opts.beforePersistentEffect } : {}),
    ...(opts.assertPersistentEffectCurrent
      ? { assertPersistentEffectCurrent: opts.assertPersistentEffectCurrent }
      : {}),
    ...(opts.operatorProfile ? { operatorProfile: opts.operatorProfile } : {}),
  });
}
