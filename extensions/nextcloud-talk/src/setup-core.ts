import { createChannelDmPolicy } from "openclaw/plugin-sdk/channel-dm-policy";
import {
  defineChannelSetupContract,
  type ChannelSetupAdapter,
  type ChannelSetupInput,
} from "openclaw/plugin-sdk/channel-setup";
import { normalizeAccountId } from "openclaw/plugin-sdk/routing";
import {
  applyAccountNameToChannelSection,
  createPromptParsedAllowFromForAccount,
  patchScopedAccountConfig,
} from "openclaw/plugin-sdk/setup";
import {
  createSetupInputPresenceValidator,
  mergeAllowFromEntries,
  createSetupTranslator,
} from "openclaw/plugin-sdk/setup-runtime";
import { formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import {
  normalizeLowercaseStringOrEmpty,
  readNonEmptyStringPreservingWhitespace as readNonEmptyUntrimmedString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveDefaultNextcloudTalkAccountId, resolveNextcloudTalkAccount } from "./accounts.js";
import type { CoreConfig } from "./types.js";

const t = createSetupTranslator();

const channel = "nextcloud-talk" as const;

type NextcloudSetupInput = ChannelSetupInput & {
  baseUrl?: string;
  secret?: string;
  secretFile?: string;
  url?: string;
  password?: string;
};

export function normalizeNextcloudTalkBaseUrl(value: string | undefined): string {
  return value?.trim().replace(/\/+$/, "") ?? "";
}

export function validateNextcloudTalkBaseUrl(value: string): string | undefined {
  if (!value) {
    return "Required";
  }
  if (!value.startsWith("http://") && !value.startsWith("https://")) {
    return "URL must start with http:// or https://";
  }
  return undefined;
}

export function setNextcloudTalkAccountConfig(
  cfg: CoreConfig,
  accountId: string,
  updates: Record<string, unknown>,
  clearFields?: readonly string[],
  useEnv?: boolean,
): CoreConfig {
  return patchScopedAccountConfig({
    cfg,
    channelKey: channel,
    accountId,
    patch: updates,
    ...(clearFields ? { clearFields } : {}),
    useEnv,
    secret: {
      sources: { botSecret: "config", botSecretFile: "secretFile" },
      envVar: "NEXTCLOUD_TALK_BOT_SECRET",
      readSource: (next, id) => {
        const account = resolveNextcloudTalkAccount({ cfg: next, accountId: id });
        return account.secretSource === "config" && account.config.botSecretFile
          ? "secretFile"
          : account.secretSource;
      },
    },
  }) as CoreConfig;
}

const promptNextcloudTalkAllowFrom: ReturnType<
  typeof createPromptParsedAllowFromForAccount
> = async (params) =>
  await createPromptParsedAllowFromForAccount<CoreConfig>({
    defaultAccountId: resolveDefaultNextcloudTalkAccountId,
    noteTitle: t("wizard.nextcloudTalk.userIdTitle"),
    noteLines: [
      t("wizard.nextcloudTalk.userIdHelpAdmin"),
      t("wizard.nextcloudTalk.userIdHelpLogs"),
      t("wizard.nextcloudTalk.userIdHelpLowercase"),
      t("wizard.channels.docs", {
        link: formatDocsLink("/channels/nextcloud-talk", "nextcloud-talk"),
      }),
    ],
    message: t("wizard.nextcloudTalk.allowFromPrompt"),
    placeholder: "username",
    parseEntries: (raw) => ({
      entries: raw
        .split(/[\n,;]+/g)
        .map(normalizeLowercaseStringOrEmpty)
        .filter(Boolean),
    }),
    getExistingAllowFrom: ({ cfg, accountId }) =>
      resolveNextcloudTalkAccount({ cfg, accountId }).config.allowFrom ?? [],
    mergeEntries: ({ existing, parsed }) =>
      mergeAllowFromEntries(
        existing.map((value) => normalizeLowercaseStringOrEmpty(String(value))),
        parsed,
      ),
    applyAllowFrom: ({ cfg, accountId, allowFrom }) =>
      setNextcloudTalkAccountConfig(cfg, accountId, {
        dmPolicy: "allowlist",
        allowFrom,
      }),
  })(params);

export const nextcloudTalkDmPolicy = createChannelDmPolicy({
  label: "Nextcloud Talk",
  channel,
  resolveAccount: (cfg, accountId) =>
    resolveNextcloudTalkAccount({
      cfg: cfg as CoreConfig,
      accountId: accountId ?? resolveDefaultNextcloudTalkAccountId(cfg as CoreConfig),
    }),
  applyPatch: ({ cfg, account, patch }) =>
    setNextcloudTalkAccountConfig(cfg as CoreConfig, account.accountId, patch),
  promptAllowFrom: promptNextcloudTalkAllowFrom,
});

const nextcloudTalkSetupAdapter: ChannelSetupAdapter = {
  singleAccountKeysToMove: ["rooms"],
  resolveAccountId: ({ accountId }) => normalizeAccountId(accountId),
  prepareAccountConfigInput: ({ input }) => {
    const setupInput = input as NextcloudSetupInput;
    return {
      ...setupInput,
      baseUrl: setupInput.baseUrl ?? readNonEmptyUntrimmedString(setupInput.url),
      secret:
        setupInput.secret ??
        readNonEmptyUntrimmedString(setupInput.token) ??
        readNonEmptyUntrimmedString(setupInput.password),
      secretFile: setupInput.secretFile ?? readNonEmptyUntrimmedString(setupInput.tokenFile),
    };
  },
  applyAccountName: ({ cfg, accountId, name }) =>
    applyAccountNameToChannelSection({
      cfg,
      channelKey: channel,
      accountId,
      name,
    }),
  validateInput: createSetupInputPresenceValidator({
    defaultAccountOnlyEnvError:
      "NEXTCLOUD_TALK_BOT_SECRET can only be used for the default account.",
    validate: ({ input }) => {
      const setupInput = input as NextcloudSetupInput;
      if (!setupInput.useEnv && !setupInput.secret && !setupInput.secretFile) {
        return "Nextcloud Talk requires bot secret or --secret-file (or --use-env).";
      }
      const normalizedBaseUrl = normalizeNextcloudTalkBaseUrl(setupInput.baseUrl);
      if (!normalizedBaseUrl) {
        return "Nextcloud Talk requires --base-url.";
      }
      const baseUrlError = validateNextcloudTalkBaseUrl(normalizedBaseUrl);
      if (baseUrlError) {
        return baseUrlError;
      }
      return null;
    },
  }),
  applyAccountConfig: ({ cfg, accountId, input }) => {
    const setupInput = input as NextcloudSetupInput;
    const namedConfig = applyAccountNameToChannelSection({
      cfg,
      channelKey: channel,
      accountId,
      name: setupInput.name,
    });
    const patch = {
      baseUrl: normalizeNextcloudTalkBaseUrl(setupInput.baseUrl),
      ...(setupInput.useEnv
        ? {}
        : setupInput.secretFile
          ? { botSecretFile: setupInput.secretFile }
          : setupInput.secret
            ? { botSecret: setupInput.secret }
            : {}),
    };
    return setNextcloudTalkAccountConfig(
      namedConfig as CoreConfig,
      accountId,
      patch,
      undefined,
      setupInput.useEnv,
    );
  },
};

function secretField<const Flags extends string, const Description extends string>(
  flags: Flags,
  description: Description,
) {
  return { kind: "string", sensitive: true, cli: { flags, description } } as const;
}

export const nextcloudTalkSetupContract = defineChannelSetupContract({
  fields: {
    baseUrl: {
      kind: "string",
      cli: { flags: "--base-url <url>", description: "Nextcloud base URL" },
    },
    url: {
      kind: "string",
      cli: { flags: "--url <url>", description: "Legacy Nextcloud base URL alias" },
    },
    secret: secretField("--secret <secret>", "Nextcloud Talk bot secret"),
    token: secretField("--token <secret>", "Legacy Nextcloud bot secret alias"),
    password: secretField("--password <secret>", "Legacy Nextcloud bot secret alias"),
    secretFile: secretField("--secret-file <path>", "Nextcloud Talk bot secret file"),
    tokenFile: secretField("--token-file <path>", "Legacy Nextcloud bot secret file alias"),
    useEnv: {
      kind: "boolean",
      cli: { flags: "--use-env", description: "Use Nextcloud Talk environment credentials" },
      envVars: ["NEXTCLOUD_TALK_BOT_SECRET"],
    },
  },
  legacyAdapter: nextcloudTalkSetupAdapter,
});
