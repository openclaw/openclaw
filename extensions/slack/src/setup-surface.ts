import { resolveBasicAllowFromEntries } from "openclaw/plugin-sdk/allow-from";
import {
  noteChannelLookupFailure,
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
import {
  resolveDefaultSlackAccountId,
  resolveSlackAccountAllowFrom,
  resolveSlackOperationToken,
} from "./accounts.js";
import { createSlackLookupClient } from "./client.js";
import { formatSlackError, getSlackWebApiErrorData } from "./errors.js";
import { resolveSlackInstallationIdentity } from "./monitor/enterprise-install.js";
import { resolveSlackChannelAllowlist, type SlackChannelResolution } from "./resolve-channels.js";
import { resolveSlackUserAllowlist } from "./resolve-users.js";
import { createSlackSetupWizardBase } from "./setup-core.js";
import {
  buildSlackAllowFromPrompt,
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
  const auth =
    resolveSlackOperationToken(
      {
        ...accountWithTokens,
        identity: accountWithTokens.config.postAs ?? "bot",
        botToken: params.credentialValues.botToken || accountWithTokens.botToken,
        userToken: params.credentialValues.userToken || accountWithTokens.userToken,
      },
      "read",
    ) ?? "";
  const entries = [...new Set([...previousKeys, ...params.entries])].filter(
    (entry) => entry !== "*",
  );
  if (entries.length > 0) {
    try {
      resolved = await resolveSlackChannelAllowlist({
        token: auth,
        entries,
      });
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
      resolved = await resolveSlackChannelAllowlist({ token: "", entries });
      if (previousKeys.length === 0) {
        await noteChannelLookupFailure({
          prompter: params.prompter,
          label: t("wizard.slack.channelsLabel"),
          error,
        });
      } else {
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
  }
  let installationKind: SlackSetupChannelAllowlist["installationKind"];
  if (
    params.entries.some(
      (entry) =>
        entry !== "*" &&
        !previousKeys.includes(entry) &&
        !resolveWorkspaceQualifiedSlackTarget(entry, "channel"),
    )
  ) {
    const identityAuth = resolveSlackSetupAuth(accountWithTokens, params.credentialValues);
    if (identityAuth) {
      try {
        const identity = resolveSlackInstallationIdentity({
          auth: await createSlackLookupClient(identityAuth).auth.test(),
        });
        if (identity.kind !== "degraded") {
          installationKind = identity.kind;
        }
      } catch (error) {
        await params.prompter.note(
          `Could not verify the Slack workspace: ${formatSlackError(error)}.`,
          t("wizard.slack.channelsLabel"),
        );
      }
    }
  }
  return { entries: params.entries, resolved, installationKind };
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
