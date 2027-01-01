import { resolveBasicAllowFromEntries } from "openclaw/plugin-sdk/allow-from";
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
import { parseSlackChannelMention, resolveSlackChannelAllowlist } from "./resolve-channels.js";
import { resolveSlackUserAllowlist } from "./resolve-users.js";
import { createSlackSetupWizardBase } from "./setup-core.js";
import {
  buildSlackAllowFromPrompt,
  SLACK_CHANNEL as channel,
  type SlackChannelAllowlist,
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
        resolveEntries: (input) => resolveSlackUserAllowlist({ ...input, cfg: params.cfg }),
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
  const auth = resolveSlackSetupAuth(accountWithTokens, params.credentialValues) || "";
  const credentialKey = accountWithTokens.config.postAs === "user" ? "userToken" : "botToken";
  const selected = new Set(params.entries);
  const channels = accountWithTokens.config.channels ?? {};
  const unselected = Object.keys(channels).filter((key) => key !== "*" && !selected.has(key));
  let preserveRules =
    params.credentialValues["__slackOriginalCredential"] ===
      JSON.stringify(auth || accountWithTokens.config[credentialKey] || null) &&
    ![...Object.keys(channels), ...params.entries].some(
      (key) => key === "*" || key.trim().toLowerCase().startsWith("team:"),
    ) &&
    !(
      params.entries.every((entry) => parseSlackChannelMention(entry).id) &&
      unselected.some((entry) => !parseSlackChannelMention(entry).id)
    );
  const entries = preserveRules ? [...params.entries, ...unselected] : params.entries;
  let keys = params.entries;
  let bindings: Map<string, string> | undefined;
  if (params.entries.length > 0) {
    try {
      const resolved = await resolveEntriesWithOptionalToken<{
        input: string;
        resolved: boolean;
        id?: string;
      }>({
        token: auth,
        entries,
        buildWithoutToken: (input) => ({ input, resolved: false, id: undefined }),
        resolveEntries: (input) => resolveSlackChannelAllowlist({ ...input, cfg: params.cfg }),
      });
      const resolvedBindings = new Map(
        resolved.flatMap((entry): [string, string][] =>
          entry.resolved && entry.id ? [[entry.input, entry.id]] : [],
        ),
      );
      bindings = resolvedBindings;
      const ids = entries.map(
        (input) => resolvedBindings.get(input) ?? parseSlackChannelMention(input).id,
      );
      preserveRules &&= ids.every(Boolean) && new Set(ids).size === ids.length;
      const requested = resolved.filter((entry) => selected.has(entry.input));
      const resolvedKeys = requested.flatMap((entry) =>
        entry.resolved && entry.id ? [entry.id] : [],
      );
      const unresolved = requested.filter((entry) => !entry.resolved).map((entry) => entry.input);
      keys = [...resolvedKeys, ...normalizeStringEntries(unresolved)];
      await noteChannelLookupSummary({
        prompter: params.prompter,
        label: t("wizard.slack.channelsLabel"),
        resolvedSections: [{ title: t("wizard.channels.resolvedTitle"), values: resolvedKeys }],
        unresolved,
      });
    } catch (error) {
      preserveRules = false;
      await noteChannelLookupFailure({
        prompter: params.prompter,
        label: t("wizard.slack.channelsLabel"),
        error,
      });
    }
  }
  return { entries: preserveRules ? params.entries : keys, preserveRules, bindings };
}

export const slackSetupWizard: ChannelSetupWizard = createSlackSetupWizardBase({
  promptAllowFrom: promptSlackAllowFrom,
  resolveAllowFromEntries: async ({ cfg, accountId, credentialValues, entries }) => {
    const auth = resolveSlackSetupAuth(inspectSlackAccount({ cfg, accountId }), credentialValues);
    return resolveBasicAllowFromEntries({
      token: auth,
      entries,
      resolveEntries: (input) => resolveSlackUserAllowlist({ ...input, cfg }),
    });
  },
  resolveGroupAllowlist: resolveSlackGroupAllowlist,
});
