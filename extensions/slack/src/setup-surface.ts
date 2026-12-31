import { resolveBasicAllowFromEntries } from "openclaw/plugin-sdk/allow-from";
import { resolveRequiredConfiguredSecretRefInputString } from "openclaw/plugin-sdk/secret-input-runtime";
import {
  noteChannelLookupFailure,
  noteChannelLookupSummary,
  patchChannelConfigForAccount,
  resolveEntriesWithOptionalToken,
  resolveSetupAccountId,
  createSetupTranslator,
  type OpenClawConfig,
  promptResolvedAllowFrom,
  splitSetupEntries,
  type WizardPrompter,
  type ChannelSetupWizard,
} from "openclaw/plugin-sdk/setup-runtime";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import { inspectSlackAccount, type InspectedSlackAccount } from "./account-inspect.js";
import { resolveDefaultSlackAccountId, resolveSlackAccountAllowFrom } from "./accounts.js";
import { createSlackLookupClient } from "./client.js";
import { resolveSlackInstallationIdentity } from "./monitor/enterprise-install.js";
import { resolveSlackChannelAllowlist } from "./resolve-channels.js";
import { resolveSlackUserAllowlist } from "./resolve-users.js";
import { createSlackSetupWizardBase } from "./setup-core.js";
import {
  buildSlackAllowFromPrompt,
  SLACK_CHANNEL as channel,
  type SlackChannelAllowlist,
  type SlackChannelSelection,
} from "./setup-shared.js";

const t = createSetupTranslator();

type SlackSetupCredentialValues = {
  botToken?: string;
  userToken?: string;
  __slackOriginalCredential?: string;
};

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
}): Promise<SlackChannelAllowlist> {
  const accountWithTokens = inspectSlackAccount({
    cfg: params.cfg,
    accountId: params.accountId,
  });
  let keys: SlackChannelSelection[] = params.entries;
  const auth = resolveSlackSetupAuth(accountWithTokens, params.credentialValues) || "";
  if (params.entries.length > 0) {
    try {
      const resolved = await resolveEntriesWithOptionalToken<{
        input: string;
        resolved: boolean;
        id?: string;
      }>({
        token: auth,
        entries: params.entries,
        buildWithoutToken: (input) => ({ input, resolved: false, id: undefined }),
        resolveEntries: resolveSlackChannelAllowlist,
      });
      const resolvedEntries = resolved.flatMap((entry) =>
        entry.resolved && entry.id ? [{ input: entry.input, id: entry.id }] : [],
      );
      const resolvedKeys = resolvedEntries.map((entry) => entry.id);
      const unresolved = resolved.filter((entry) => !entry.resolved).map((entry) => entry.input);
      keys = [...resolvedEntries, ...normalizeStringEntries(unresolved)];
      await noteChannelLookupSummary({
        prompter: params.prompter,
        label: t("wizard.slack.channelsLabel"),
        resolvedSections: [{ title: t("wizard.channels.resolvedTitle"), values: resolvedKeys }],
        unresolved,
      });
    } catch (error) {
      await noteChannelLookupFailure({
        prompter: params.prompter,
        label: t("wizard.slack.channelsLabel"),
        error,
      });
    }
  }
  const credentialKey = accountWithTokens.config.postAs === "user" ? "userToken" : "botToken";
  return {
    entries: keys,
    preserveRules:
      Object.keys(accountWithTokens.config.channels ?? {}).length > 0 &&
      (await isSameSlackSetupConnection({
        cfg: params.cfg,
        path: `channels.slack.accounts.${params.accountId}.${credentialKey}`,
        original: params.credentialValues["__slackOriginalCredential"],
        current: auth || accountWithTokens.config[credentialKey] || null,
      })),
  };
}

async function isSameSlackSetupConnection(params: {
  cfg: OpenClawConfig;
  path: string;
  original?: string;
  current: unknown;
}): Promise<boolean> {
  if (!params.original) {
    return false;
  }
  if (params.original === JSON.stringify(params.current)) {
    return true;
  }
  try {
    const original: unknown = JSON.parse(params.original);
    const [before, after] = await Promise.all(
      [original, params.current].map(async (value) =>
        typeof value === "string"
          ? value
          : await resolveRequiredConfiguredSecretRefInputString({
              config: params.cfg,
              env: process.env,
              value,
              path: params.path,
            }),
      ),
    );
    if (!before || !after) {
      return false;
    }
    if (before === after) {
      return true;
    }
    const scopes = await Promise.all(
      [before, after].map(async (token) => {
        const identity = resolveSlackInstallationIdentity({
          auth: await createSlackLookupClient(token).auth.test(),
        });
        return identity.kind === "workspace"
          ? `workspace:${identity.teamId}`
          : identity.kind === "enterprise"
            ? `enterprise:${identity.enterpriseId}`
            : undefined;
      }),
    );
    return Boolean(scopes[0] && scopes[0] === scopes[1]);
  } catch {
    return false;
  }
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
