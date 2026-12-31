import { resolveAccountKey } from "openclaw/plugin-sdk/account-resolution";
import { resolveBasicAllowFromEntries } from "openclaw/plugin-sdk/allow-from";
import {
  patchChannelConfigForAccount,
  resolveSetupAccountId,
  type OpenClawConfig,
  promptResolvedAllowFrom,
  splitSetupEntries,
  type WizardPrompter,
  type ChannelSetupWizard,
} from "openclaw/plugin-sdk/setup-runtime";
import { inspectSlackAccount, type InspectedSlackAccount } from "./account-inspect.js";
import { resolveDefaultSlackAccountId, resolveSlackAccountAllowFrom } from "./accounts.js";
import { createSlackLookupClient } from "./client.js";
import { formatSlackError, getSlackWebApiErrorData } from "./errors.js";
import {
  assertEnterpriseSlackPolicyConfig,
  resolveSlackInstallationIdentity,
  type SlackInstallationIdentity,
} from "./monitor/enterprise-install.js";
import { resolveSlackChannelAllowlist } from "./resolve-channels.js";
import { resolveSlackUserAllowlist } from "./resolve-users.js";
import { createSlackSetupWizardBase } from "./setup-core.js";
import {
  buildSlackAllowFromPrompt,
  listSlackSetupChannelConsumers,
  slackSetupError,
  SLACK_CHANNEL as channel,
  type SlackSetupChannelAllowlist,
} from "./setup-shared.js";
import { formatSlackTarget, parseSlackTarget, type SlackTarget } from "./target-parsing.js";

type SlackSetupCredentialValues = { botToken?: string; userToken?: string };

function resolveSlackSetupAuth(
  account: InspectedSlackAccount,
  credentialValues: SlackSetupCredentialValues,
): string | undefined {
  if (account.config.postAs === "user") {
    return credentialValues.userToken || account.userToken;
  }
  return credentialValues.botToken || account.botToken;
}

async function resolveSlackSetupCredential(
  cfg: OpenClawConfig,
  account: InspectedSlackAccount,
  field: keyof SlackSetupCredentialValues,
): Promise<string | undefined> {
  const current = account[field];
  if (current || !account.config[field]) {
    return current;
  }
  const { resolveRequiredConfiguredSecretRefInputString } =
    await import("openclaw/plugin-sdk/secret-input-runtime");
  const accounts = cfg.channels?.slack?.accounts;
  const accountKey = resolveAccountKey(accounts, account.accountId);
  const prefix =
    accountKey !== undefined && Object.hasOwn(accounts?.[accountKey] ?? {}, field)
      ? `channels.slack.accounts.${accountKey}`
      : "channels.slack";
  account[field] = await resolveRequiredConfiguredSecretRefInputString({
    config: cfg,
    env: process.env,
    value: account.config[field],
    path: `${prefix}.${field}`,
  });
  return account[field];
}

async function verifySlackSetupConnection(
  cfg: OpenClawConfig,
  account: InspectedSlackAccount,
  field: keyof SlackSetupCredentialValues = account.config.postAs === "user"
    ? "userToken"
    : "botToken",
): Promise<SlackInstallationIdentity> {
  try {
    const token = await resolveSlackSetupCredential(cfg, account, field);
    if (!token) {
      throw new Error("Slack connection is unavailable");
    }
    const identity = resolveSlackInstallationIdentity({
      auth: await createSlackLookupClient(token).auth.test(),
    });
    if (identity.kind === "degraded") {
      throw new Error("Slack connection is unavailable");
    }
    return identity;
  } catch {
    throw slackSetupError(
      `Could not check Slack account "${account.accountId}". Reconnect it and try again.`,
    );
  }
}

async function promptSlackAllowFrom(params: {
  cfg: OpenClawConfig;
  prompter: WizardPrompter;
  accountId?: string;
}): Promise<OpenClawConfig> {
  const accountId = resolveSetupAccountId({
    accountId: params.accountId,
    defaultAccountId: resolveDefaultSlackAccountId(params.cfg),
  });
  const account = inspectSlackAccount({ cfg: params.cfg, accountId });
  const prompt = buildSlackAllowFromPrompt();
  await params.prompter.note(prompt.helpLines.join("\n"), prompt.helpTitle);
  const allowFrom = await promptResolvedAllowFrom({
    prompter: params.prompter,
    existing: resolveSlackAccountAllowFrom({ cfg: params.cfg, accountId }) ?? [],
    token: account.userToken ?? account.botToken ?? "",
    message: prompt.message,
    placeholder: prompt.placeholder,
    label: prompt.helpTitle,
    parseInputs: splitSetupEntries,
    parseId: prompt.parseId,
    invalidWithoutTokenNote: prompt.invalidWithoutCredentialNote,
    resolveEntries: async ({ token, entries }) =>
      await resolveBasicAllowFromEntries({
        token,
        entries,
        resolveEntries: resolveSlackUserAllowlist,
      }),
  });
  return patchChannelConfigForAccount({
    cfg: params.cfg,
    channel,
    accountId: account.accountId,
    patch: {
      allowFrom,
      dm: {
        ...account.config.dm,
        enabled: typeof account.config.dm?.enabled === "boolean" ? account.config.dm.enabled : true,
      },
    },
  });
}

async function resolveSlackSetupEntries(
  cfg: OpenClawConfig,
  account: InspectedSlackAccount,
  entries: string[],
  identity?: SlackInstallationIdentity,
) {
  let resolved = await resolveSlackChannelAllowlist({ token: "", entries });
  if (resolved.every((entry) => entry.resolved)) {
    return resolved;
  }
  let usedReadAccess = false;
  try {
    if (account.config.postAs !== "user" && account.userTokenStatus !== "missing") {
      try {
        const token = await resolveSlackSetupCredential(cfg, account, "userToken");
        if (token) {
          resolved = await resolveSlackChannelAllowlist({ token, entries });
          usedReadAccess = true;
        }
      } catch {}
    }
    if (!usedReadAccess) {
      const token = await resolveSlackSetupCredential(
        cfg,
        account,
        account.config.postAs === "user" ? "userToken" : "botToken",
      );
      resolved = await resolveSlackChannelAllowlist({ token: token ?? "", entries });
    }
  } catch (error) {
    const action =
      getSlackWebApiErrorData(error)?.error === "missing_scope"
        ? " Grant the required Slack read permissions and reinstall the app, then try again."
        : " Check the channel names and Slack connection, then try again.";
    throw slackSetupError(
      "Could not look up Slack channels " +
        entries
          .filter((entry) => !resolved.find((result) => result.input === entry)?.resolved)
          .join(", ") +
        ": " +
        formatSlackError(error) +
        "." +
        action,
    );
  }
  if (usedReadAccess && identity?.kind === "workspace") {
    const readIdentity = await verifySlackSetupConnection(cfg, account, "userToken");
    if (
      readIdentity.kind !== "workspace" ||
      readIdentity.teamId.toLowerCase() !== identity.teamId.toLowerCase()
    ) {
      throw slackSetupError(
        "Check that this account's bot and read access use the same Slack workspace, then try again.",
      );
    }
  }
  return resolved;
}

async function resolveSlackGroupAllowlist(params: {
  cfg: OpenClawConfig;
  initialCfg?: OpenClawConfig;
  accountId: string;
  entries: string[];
}): Promise<SlackSetupChannelAllowlist> {
  const account = inspectSlackAccount({ cfg: params.cfg, accountId: params.accountId });
  const previous = account.config.channels ?? {};
  const previousEntries = Object.entries(previous);
  const additions = params.entries.filter((entry) => !Object.hasOwn(previous, entry));
  const channels = new Map(
    previousEntries.filter(([key, rule]) => rule.enabled === false || params.entries.includes(key)),
  );
  if (additions.length === 0) {
    return Object.fromEntries(channels);
  }
  const entries = [...new Set([...Object.keys(previous), ...params.entries])].filter(
    (key) => key !== "*",
  );
  const unscoped = (key: string) => key !== "*" && !/^team:/i.test(key);
  const hasBareAddition = additions.some(unscoped);
  const hasUnscopedRule = previousEntries.some(([key]) => unscoped(key));
  const verified = [];
  for (const accountId of hasBareAddition || hasUnscopedRule
    ? listSlackSetupChannelConsumers(params.cfg, account.accountId)
    : []) {
    const consumer =
      accountId === account.accountId
        ? account
        : inspectSlackAccount({ cfg: params.cfg, accountId });
    verified.push({
      account: consumer,
      identity: await verifySlackSetupConnection(params.cfg, consumer),
    });
  }
  const selected = verified.find((entry) => entry.account.accountId === account.accountId);
  const workspaceId =
    selected?.identity.kind === "workspace" ? selected.identity.teamId.toLowerCase() : undefined;
  const resolved = await resolveSlackSetupEntries(params.cfg, account, entries, selected?.identity);
  const targets = new Map<string, SlackTarget>();
  for (const entry of resolved) {
    const target = entry.resolved && entry.id ? parseSlackTarget(entry.id) : undefined;
    if (target?.kind === "channel") {
      if (target.teamId && additions.includes(entry.input)) {
        target.raw = formatSlackTarget({
          kind: "channel",
          teamId: target.teamId.toUpperCase(),
          id: target.id.toUpperCase(),
        });
        try {
          assertEnterpriseSlackPolicyConfig({
            accountId: account.accountId,
            config: { channels: { [target.raw]: {} } },
          });
        } catch {
          throw slackSetupError(
            "Use team:<workspace-id>:channel:<channel-id> for workspace-qualified channels.",
          );
        }
      }
      targets.set(entry.input, target);
    }
  }
  const missing = entries.filter((entry) => !targets.has(entry));
  if (missing.length > 0) {
    throw slackSetupError(
      "Could not identify these Slack channels: " +
        missing.join(", ") +
        ". Check the channel names and Slack access, then try again.",
    );
  }
  if (
    params.initialCfg &&
    hasUnscopedRule &&
    previousEntries.some(
      ([key, rule]) =>
        rule.enabled !== false &&
        unscoped(key) &&
        !params.entries.includes(key) &&
        additions.some((input) => {
          const target = targets.get(input);
          return (
            target &&
            target.raw !== key &&
            (!target.teamId || target.teamId.toLowerCase() === workspaceId) &&
            targets.get(key)?.id.toLowerCase() === target.id.toLowerCase()
          );
        }),
    )
  ) {
    const initial = inspectSlackAccount({ cfg: params.initialCfg, accountId: account.accountId });
    const field = account.config.postAs === "user" ? "userToken" : "botToken";
    if (
      initial.config.postAs !== account.config.postAs ||
      JSON.stringify(initial.config[field]) !== JSON.stringify(account.config[field])
    ) {
      const savedIdentity = await verifySlackSetupConnection(params.initialCfg, initial);
      if (
        savedIdentity.kind !== "workspace" ||
        !workspaceId ||
        savedIdentity.teamId.toLowerCase() !== workspaceId
      ) {
        throw slackSetupError(
          "This connection uses a different workspace. Keep the previous connection while changing saved channel rules, or edit those rules separately.",
        );
      }
    }
  }
  const savedScopes = [{ targets, workspaceId }];
  if (hasUnscopedRule) {
    for (const consumer of verified) {
      if (consumer.account === account || consumer.identity.kind !== "workspace") {
        continue;
      }
      const resolvedSaved = await resolveSlackSetupEntries(
        params.cfg,
        consumer.account,
        Object.keys(previous).filter((key) => key !== "*"),
        consumer.identity,
      );
      const savedTargets = new Map<string, SlackTarget>();
      for (const entry of resolvedSaved) {
        const target = entry.resolved && entry.id ? parseSlackTarget(entry.id) : undefined;
        if (target?.kind !== "channel") {
          throw slackSetupError(
            "Could not identify " +
              entry.input +
              ' for Slack account "' +
              consumer.account.accountId +
              '". Check its channel access, then try again.',
          );
        }
        savedTargets.set(entry.input, target);
      }
      savedScopes.push({
        targets: savedTargets,
        workspaceId: consumer.identity.teamId.toLowerCase(),
      });
    }
  }
  const matchingRules = (target: SlackTarget, requireWorkspace: boolean) =>
    previousEntries.filter(([key]) =>
      savedScopes.some((scope) => {
        const saved = scope.targets.get(key);
        const sourceTeam = saved?.teamId?.toLowerCase() ?? scope.workspaceId;
        const targetTeam = target.teamId?.toLowerCase() ?? workspaceId;
        return (
          saved &&
          saved.id.toLowerCase() === target.id.toLowerCase() &&
          (!requireWorkspace || (sourceTeam && sourceTeam === targetTeam))
        );
      }),
    );
  const sharedWorkspace = verified.every(
    ({ identity }) =>
      identity.kind === "workspace" && identity.teamId.toLowerCase() === workspaceId,
  );
  for (const input of additions) {
    const target = targets.get(input);
    const matching = target ? matchingRules(target, true) : [];
    if (matching.length > 1) {
      throw slackSetupError(
        "Several saved rules apply to " +
          input +
          ". Edit the channel settings directly instead of combining the rules.",
      );
    }
    const saved = matching[0];
    if (saved && target?.raw === saved[0]) {
      channels.set(saved[0], saved[1]);
      continue;
    }
    if (target && !target.teamId && !sharedWorkspace && matchingRules(target, false).length > 0) {
      throw slackSetupError(
        "These channel rules are shared across workspaces. Use a workspace-qualified channel ID.",
      );
    }
    if (saved && (saved[1].enabled === false || channels.has(saved[0]))) {
      continue;
    }
    channels.set(target?.raw ?? input, saved?.[1] ?? { enabled: true });
  }
  const result = Object.fromEntries(channels);
  for (const entry of verified) {
    if (entry.identity.kind === "enterprise") {
      try {
        assertEnterpriseSlackPolicyConfig({
          accountId: entry.account.accountId,
          config: { ...entry.account.config, channels: result },
        });
      } catch {
        throw slackSetupError(
          'Account "' +
            entry.account.accountId +
            '" uses Enterprise Grid. Include the workspace ID with each channel and use Slack IDs for people.',
        );
      }
    }
  }
  return result;
}

export const slackSetupWizard: ChannelSetupWizard = createSlackSetupWizardBase({
  promptAllowFrom: promptSlackAllowFrom,
  resolveAllowFromEntries: async ({ cfg, accountId, credentialValues, entries }) => {
    const auth = resolveSlackSetupAuth(inspectSlackAccount({ cfg, accountId }), credentialValues);
    return resolveBasicAllowFromEntries({
      token: auth,
      entries,
      resolveEntries: resolveSlackUserAllowlist,
    });
  },
  resolveGroupAllowlist: resolveSlackGroupAllowlist,
});
