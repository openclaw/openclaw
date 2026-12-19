import {
  DEFAULT_ACCOUNT_ID,
  normalizeAccountId,
  resolveAccountKey,
} from "openclaw/plugin-sdk/account-resolution";
import { parseAllowFromEntries } from "openclaw/plugin-sdk/allow-from";
import { createChannelDmPolicy } from "openclaw/plugin-sdk/channel-dm-policy";
import {
  defineChannelSetupContract,
  type ChannelSetupInput,
} from "openclaw/plugin-sdk/channel-setup";
import {
  createCliPathTextInput,
  createDelegatedSetupWizardProxy,
  createDelegatedTextInputShouldPrompt,
  createPatchedAccountSetupAdapter,
  promptParsedAllowFromForAccount,
  setAccountAllowFromForChannel,
  setSetupChannelEnabled,
  createSetupTranslator,
  type ChannelSetupAdapter,
  type ChannelSetupWizard,
  type ChannelSetupWizardTextInput,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/setup-runtime";
import { formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveDefaultIMessageAccountId, resolveIMessageAccount } from "./accounts.js";
import { IMESSAGE_CHAT_TARGET_PREFIX_RE } from "./normalize.js";
import { normalizeIMessageHandle } from "./targets.js";

const t = createSetupTranslator();

const channel = "imessage" as const;

export const IMESSAGE_INSTALL_COMMAND = "brew install steipete/tap/imsg";
export const IMESSAGE_UPDATE_COMMAND = "brew update && brew upgrade imsg";

const HOMEBREW_IMSG_PATHS = new Set([
  "/opt/homebrew/bin/imsg",
  "/opt/homebrew/opt/imsg/bin/imsg",
  "/usr/local/bin/imsg",
  "/usr/local/opt/imsg/bin/imsg",
]);

export function normalizeIMessageCliPathForSetup(cliPath: string | undefined): string {
  return cliPath?.trim() || "imsg";
}

export function isAutoManagedIMessageCliPath(
  cliPath: string | undefined,
  opts?: { explicit?: boolean },
): boolean {
  const normalized = normalizeIMessageCliPathForSetup(cliPath);
  return (!opts?.explicit && normalized === "imsg") || HOMEBREW_IMSG_PATHS.has(normalized);
}

type IMessageSetupInput = ChannelSetupInput & {
  cliPath?: string;
  dbPath?: string;
  service?: "imessage" | "sms" | "auto";
  region?: string;
};

export function parseIMessageAllowFromEntries(raw: string): { entries: string[]; error?: string } {
  return parseAllowFromEntries(raw, (entry) => {
    const lower = normalizeLowercaseStringOrEmpty(entry).replace(
      /^(?:(?:imessage|sms|auto):\s*)+/,
      "",
    );
    if (IMESSAGE_CHAT_TARGET_PREFIX_RE.test(lower)) {
      return { error: `iMessage allowFrom entries must be sender handles: ${entry}` };
    }
    if (!normalizeIMessageHandle(entry)) {
      return { error: `Invalid handle: ${entry}` };
    }
    return { value: entry };
  });
}

function buildIMessageSetupPatch(input: IMessageSetupInput) {
  return {
    ...(input.cliPath ? { cliPath: input.cliPath } : {}),
    ...(input.dbPath ? { dbPath: input.dbPath } : {}),
    ...(input.service ? { service: input.service } : {}),
    ...(input.region ? { region: input.region } : {}),
  };
}

export const imessageDmPolicy = createChannelDmPolicy({
  label: "iMessage",
  channel,
  resolveAccount: (cfg, accountId) => resolveIMessageAccount({ cfg, accountId }),
  setupSurface: () => imessageSetupAdapter,
  promptAllowFrom: async (params) =>
    promptParsedAllowFromForAccount({
      cfg: params.cfg,
      accountId: params.accountId,
      defaultAccountId: resolveDefaultIMessageAccountId(params.cfg),
      prompter: params.prompter,
      noteTitle: "iMessage allowlist",
      noteLines: [
        "Allowlist iMessage DMs by sender handle.",
        "Examples:",
        "- +15555550123",
        "- user@example.com",
        "Multiple entries: comma-separated.",
        `Docs: ${formatDocsLink("/channels/imessage", "imessage")}`,
      ],
      message: "iMessage allowFrom (sender handle)",
      placeholder: "+15555550123, user@example.com",
      parseEntries: parseIMessageAllowFromEntries,
      getExistingAllowFrom: ({ cfg, accountId }) =>
        resolveIMessageAccount({ cfg, accountId }).config.allowFrom ?? [],
      applyAllowFrom: ({ cfg, accountId, allowFrom }) =>
        setAccountAllowFromForChannel({
          cfg,
          channel,
          accountId,
          allowFrom,
          setupSurface: imessageSetupAdapter,
        }),
    }),
});

export function createIMessageCliPathTextInput(
  shouldPrompt: NonNullable<ChannelSetupWizardTextInput["shouldPrompt"]>,
): ChannelSetupWizardTextInput {
  return createCliPathTextInput({
    inputKey: "cliPath",
    message: "imsg CLI path",
    resolvePath: ({ cfg, accountId }) =>
      resolveIMessageAccount({ cfg, accountId }).config.cliPath ?? "imsg",
    shouldPrompt,
    helpTitle: "iMessage",
    helpLines: [
      "imsg CLI path required to enable iMessage.",
      `Install imsg on the Messages Mac: ${IMESSAGE_INSTALL_COMMAND}`,
      `Update imsg when channel checks report missing RPC or private API capabilities: ${IMESSAGE_UPDATE_COMMAND}`,
    ],
  });
}

export const imessageCompletionNote = {
  title: "iMessage next steps",
  lines: [
    "For the usual setup, run OpenClaw on the Mac signed into Messages.",
    "If the Gateway runs elsewhere, set cliPath to a transparent SSH wrapper that runs imsg on the Messages Mac.",
    `Install imsg on the Messages Mac: ${IMESSAGE_INSTALL_COMMAND}`,
    `Update imsg after imsg fixes or missing-capability errors: ${IMESSAGE_UPDATE_COMMAND}`,
    "Private API mode is strongly encouraged for replies, tapbacks, effects, polls, attachments, and group actions.",
    "After Private API setup, run `imsg launch`, then `openclaw channels status --probe`.",
    "Give OpenClaw Full Disk Access to the Messages database.",
    "Grant Automation permission for Messages when prompted.",
    "List chats with: imsg chats --limit 20",
    `Docs: ${formatDocsLink("/channels/imessage", "imessage")}`,
  ],
};

const baseSetup = createPatchedAccountSetupAdapter({
  channelKey: channel,
  buildPatch: buildIMessageSetupPatch,
});

const imessageSetupAdapter: ChannelSetupAdapter = {
  ...baseSetup,
  applyAccountConfig: (params) => {
    const { cfg, accountId, input } = params;
    const section = cfg.channels?.imessage;
    const accounts = section?.accounts;
    const key =
      normalizeAccountId(accountId) === DEFAULT_ACCOUNT_ID
        ? resolveAccountKey(accounts, DEFAULT_ACCOUNT_ID)
        : undefined;
    if (!accounts || !key) {
      return baseSetup.applyAccountConfig(params);
    }
    const name = input.name?.trim();
    const account = {
      ...accounts[key],
      ...buildIMessageSetupPatch(input),
      ...(name ? { name } : {}),
    };
    const imessage = { ...section, enabled: true, accounts: { ...accounts, [key]: account } };
    if (name) {
      delete imessage.name;
    }
    return { ...cfg, channels: { ...cfg.channels, imessage } };
  },
  singleAccountKeysToMove: ["cliPath", "dbPath", "service", "region"],
};

export const imessageSetupContract = defineChannelSetupContract({
  fields: {
    cliPath: {
      kind: "string",
      cli: { flags: "--cli-path <path>", description: "iMessage CLI path" },
    },
    dbPath: {
      kind: "string",
      cli: { flags: "--db-path <path>", description: "iMessage database path" },
    },
    service: {
      kind: "choice",
      choices: ["imessage", "sms", "auto"],
      cli: { flags: "--service <service>", description: "iMessage service" },
    },
    region: {
      kind: "string",
      cli: { flags: "--region <region>", description: "SMS region" },
    },
  },
  legacyAdapter: imessageSetupAdapter,
});

const imessageSetupStatusLabels = {
  configuredLabel: t("wizard.channels.statusConfigured"),
  unconfiguredLabel: t("wizard.channels.statusNeedsSetup"),
  configuredHint: t("wizard.imessage.imsgFound"),
  unconfiguredHint: t("wizard.imessage.imsgMissing"),
  configuredScore: 1,
  unconfiguredScore: 0,
};

export const imessageSetupStatusBase = {
  ...imessageSetupStatusLabels,
  resolveConfigured: ({ cfg, accountId }: { cfg: OpenClawConfig; accountId?: string }) =>
    resolveIMessageAccount({ cfg, accountId }).configured,
};

export function createIMessageSetupWizardProxy(loadWizard: () => Promise<ChannelSetupWizard>) {
  return createDelegatedSetupWizardProxy({
    channel,
    loadWizard,
    status: imessageSetupStatusLabels,
    delegatePrepare: true,
    credentials: [],
    textInputs: [
      createIMessageCliPathTextInput(
        createDelegatedTextInputShouldPrompt({
          loadWizard,
          inputKey: "cliPath",
        }),
      ),
    ],
    completionNote: imessageCompletionNote,
    dmPolicy: imessageDmPolicy,
    disable: (cfg: OpenClawConfig) => setSetupChannelEnabled(cfg, channel, false),
  });
}
