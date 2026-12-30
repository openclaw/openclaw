import { resolveAccountKey } from "openclaw/plugin-sdk/account-resolution";
import { resolveBasicAllowFromEntries } from "openclaw/plugin-sdk/allow-from";
import {
  noteChannelLookupSummary,
  patchChannelConfigForAccount,
  resolveSetupAccountId,
  createSetupTranslator,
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
import { resolveSlackInstallationIdentity } from "./monitor/enterprise-install.js";
import { resolveSlackChannelAllowlist, type SlackChannelResolution } from "./resolve-channels.js";
import { resolveSlackUserAllowlist } from "./resolve-users.js";
import { createSlackSetupWizardBase } from "./setup-core.js";
import {
  buildSlackAllowFromPrompt,
  listSlackSetupChannelConsumers,
  SLACK_CHANNEL as channel,
  type SlackSetupChannelAllowlist,
} from "./setup-shared.js";
import { resolveWorkspaceQualifiedSlackTarget } from "./target-parsing.js";

const t = createSetupTranslator();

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
  credentialValues: SlackSetupCredentialValues,
  field: keyof SlackSetupCredentialValues,
): Promise<string | undefined> {
  const current = credentialValues[field] || account[field];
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

async function resolveSlackGroupAllowlist(params: {
  cfg: OpenClawConfig;
  accountId: string;
  credentialValues: SlackSetupCredentialValues;
  entries: string[];
  prompter: { note: (message: string, title?: string) => Promise<void> };
}) {
  let resolved: SlackChannelResolution[] = [];
  const accountWithTokens = inspectSlackAccount({
    cfg: params.cfg,
    accountId: params.accountId,
  });
  const previousKeys = Object.keys(accountWithTokens.config.channels ?? {});
  if (params.entries.every((entry) => previousKeys.includes(entry))) {
    return { entries: params.entries, resolved };
  }
  const entries = [...new Set([...previousKeys, ...params.entries])].filter(
    (entry) => entry !== "*",
  );
  if (entries.length > 0) {
    resolved = await resolveSlackChannelAllowlist({ token: "", entries });
    try {
      if (resolved.some((entry) => !entry.resolved)) {
        const field =
          accountWithTokens.config.postAs === "user" ||
          params.credentialValues.userToken ||
          accountWithTokens.userTokenStatus !== "missing"
            ? "userToken"
            : "botToken";
        const auth = await resolveSlackSetupCredential(
          params.cfg,
          accountWithTokens,
          params.credentialValues,
          field,
        );
        resolved = await resolveSlackChannelAllowlist({ token: auth ?? "", entries });
      }
      const selected = resolved.filter((entry) => params.entries.includes(entry.input));
      const resolvedKeys = selected
        .filter((entry) => entry.resolved && entry.id)
        .map((entry) => entry.id as string);
      const unresolved = selected.filter((entry) => !entry.resolved).map((entry) => entry.input);
      if (previousKeys.length === 0 || resolved.every((entry) => entry.resolved)) {
        await noteChannelLookupSummary({
          prompter: params.prompter,
          label: t("wizard.slack.channelsLabel"),
          resolvedSections: [{ title: t("wizard.channels.resolvedTitle"), values: resolvedKeys }],
          unresolved,
        });
      }
    } catch (error) {
      const guidance =
        getSlackWebApiErrorData(error)?.error === "missing_scope"
          ? " Grant the required Slack read permissions and reinstall the app, then try again."
          : "";
      await params.prompter.note(
        `Channel lookup failed: ${formatSlackError(error)}.${guidance}`,
        t("wizard.slack.channelsLabel"),
      );
    }
  }
  const installationIdentities: NonNullable<SlackSetupChannelAllowlist["installationIdentities"]> =
    {};
  if (
    params.entries.some(
      (entry) =>
        entry !== "*" &&
        !previousKeys.includes(entry) &&
        !resolveWorkspaceQualifiedSlackTarget(entry, "channel"),
    )
  ) {
    for (const accountId of listSlackSetupChannelConsumers(params.cfg, params.accountId)) {
      try {
        const account =
          accountId === accountWithTokens.accountId
            ? accountWithTokens
            : inspectSlackAccount({ cfg: params.cfg, accountId });
        const identityAuth = await resolveSlackSetupCredential(
          params.cfg,
          account,
          accountId === accountWithTokens.accountId ? params.credentialValues : {},
          account.config.postAs === "user" ? "userToken" : "botToken",
        );
        if (!identityAuth) {
          continue;
        }
        const identity = resolveSlackInstallationIdentity({
          auth: await createSlackLookupClient(identityAuth).auth.test(),
        });
        installationIdentities[accountId] = identity;
      } catch (error) {
        await params.prompter.note(
          `Could not verify Slack access for account "${accountId}": ${formatSlackError(error)}.`,
          t("wizard.slack.channelsLabel"),
        );
      }
    }
  }
  return { entries: params.entries, resolved, installationIdentities };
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
