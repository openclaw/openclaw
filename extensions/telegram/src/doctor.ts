import {
  ACCESS_GROUP_ALLOW_FROM_PREFIX,
  parseAccessGroupAllowFromEntry,
} from "openclaw/plugin-sdk/access-groups";
import type {
  ChannelDoctorAdapter,
  ChannelDoctorEmptyAllowlistAccountContext,
} from "openclaw/plugin-sdk/channel-contract";
import {
  resolveChannelStreamingBlockEnabled,
  resolveChannelStreamingPreviewToolProgress,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveGatewayPort } from "openclaw/plugin-sdk/gateway-config-runtime";
import {
  asObjectRecord,
  collectChannelAccountScopes,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTelegramLegacyWebhookListener } from "./account-config.js";
import { inspectTelegramAccount } from "./account-inspect.js";
import {
  listTelegramAccountIds,
  mergeTelegramAccountConfig,
  resolveDefaultTelegramAccountId,
  resolveTelegramAccount,
} from "./accounts.js";
import { isNumericTelegramSenderUserId, normalizeTelegramAllowFromEntry } from "./allow-from.js";
import { lookupTelegramChatId } from "./api-fetch.js";
import { hasTelegramBotEndpointApiRoot } from "./api-root.js";
import {
  legacyConfigRules as TELEGRAM_LEGACY_CONFIG_RULES,
  normalizeCompatibilityConfig as normalizeTelegramCompatibilityConfig,
} from "./doctor-contract.js";
import { resolveTelegramPreviewStreamMode } from "./preview-streaming.js";
import {
  DEFAULT_TELEGRAM_WEBHOOK_PATH,
  resolveTelegramWebhookPathConflict,
} from "./webhook-route.js";

type TelegramAllowFromInvalidHit = {
  path: string;
  entry: string;
  kind: "sender" | "groupReference" | "groupMember";
};
type TelegramApiRootBotEndpointHit = {
  path: string;
  pathSegments: string[];
  normalized: string;
};
type DoctorAllowFromList = Array<string | number>;
type DoctorAccountRecord = Record<string, unknown>;

type TelegramAllowFromListRef = {
  pathLabel: string;
  holder: Record<string, unknown>;
  key: "allowFrom" | "groupAllowFrom";
};

function sanitizeForLog(value: string): string {
  return value.replace(/\p{Cc}+/gu, " ").trim();
}

function hasAllowFromEntries(values?: DoctorAllowFromList): boolean {
  return Array.isArray(values) && values.some((entry) => normalizeOptionalString(String(entry)));
}

function collectTelegramAllowFromLists(
  prefix: string,
  account: Record<string, unknown>,
): TelegramAllowFromListRef[] {
  const refs: TelegramAllowFromListRef[] = [
    { pathLabel: `${prefix}.allowFrom`, holder: account, key: "allowFrom" },
    { pathLabel: `${prefix}.groupAllowFrom`, holder: account, key: "groupAllowFrom" },
  ];
  const collect = (
    holder: Record<string, unknown>,
    parentPath: string,
    children: "groups" | "topics",
  ) => {
    for (const [id, value] of Object.entries(asObjectRecord(holder[children]) ?? {})) {
      const child = asObjectRecord(value);
      if (!child) {
        continue;
      }
      const path = `${parentPath}.${children}.${id}`;
      refs.push({ pathLabel: `${path}.allowFrom`, holder: child, key: "allowFrom" });
      if (children === "groups") {
        collect(child, path, "topics");
      }
    }
  };
  collect(account, prefix, "groups");
  return refs;
}

function describeConfigValueType(value: unknown): string {
  if (Array.isArray(value)) {
    return "array";
  }
  if (value === null) {
    return "null";
  }
  return typeof value;
}

function collectTelegramMalformedGroupsWarnings(params: {
  cfg: OpenClawConfig;
  doctorFixCommand: string;
}): string[] {
  const scope = collectChannelAccountScopes({ cfg: params.cfg, channelId: "telegram" }).find(
    ({ account }) => Object.hasOwn(account, "groups") && !asObjectRecord(account.groups),
  );
  if (!scope) {
    return [];
  }
  return [
    `- ${sanitizeForLog(`${scope.prefix}.groups`)} has invalid Telegram groups shape (${describeConfigValueType(scope.account.groups)}); expected an object map keyed by Telegram group/chat id, not an array, string, or null.`,
    `- Example shape: channels.telegram.groups."-1001234567890".topics."99" = { agentId: "support" }. Use topics for forum-topic routing, then rerun ${params.doctorFixCommand} for any remaining Telegram config cleanup.`,
  ];
}

function plainRecord(value: unknown) {
  const record = asObjectRecord(value);
  const prototype: unknown = record ? Object.getPrototypeOf(record) : undefined;
  return prototype === Object.prototype || prototype === null ? record : undefined;
}

function isTelegramGroupReference(entry: unknown): boolean {
  return String(entry).trim().startsWith(ACCESS_GROUP_ALLOW_FROM_PREFIX);
}

function scanTelegramInvalidAllowFromEntries(cfg: OpenClawConfig): TelegramAllowFromInvalidHit[] {
  const hits: TelegramAllowFromInvalidHit[] = [];
  const groups = plainRecord(cfg.accessGroups);
  for (const scope of collectChannelAccountScopes({ cfg, channelId: "telegram" })) {
    for (const { pathLabel, holder, key } of collectTelegramAllowFromLists(
      scope.prefix,
      scope.account,
    )) {
      const list = holder[key];
      if (!Array.isArray(list)) {
        continue;
      }
      for (const entry of list) {
        const normalized = normalizeTelegramAllowFromEntry(entry);
        if (!normalized || normalized === "*" || isNumericTelegramSenderUserId(normalized)) {
          continue;
        }
        const name = parseAccessGroupAllowFromEntry(String(entry));
        const group =
          name && groups && Object.hasOwn(groups, name) ? plainRecord(groups[name]) : undefined;
        const members = group?.type === "message.senders" ? plainRecord(group.members) : undefined;
        const memberKeys = ["*", "telegram"];
        const lists =
          members &&
          memberKeys.map((memberKey) => (memberKey in members ? members[memberKey] : []));
        if (
          lists?.every(Array.isArray) &&
          lists.flat().every((value) => typeof value === "string" || typeof value === "number")
        ) {
          for (const [index, memberList] of lists.entries()) {
            const path = `accessGroups.${name}.members.${memberKeys[index]}`;
            memberList.forEach((value) => {
              const member = String(value).trim();
              const id = member.replace(/^(telegram|tg):/i, "");
              if (member && member !== "*" && !isNumericTelegramSenderUserId(id)) {
                hits.push({ path, entry: member, kind: "groupMember" });
              }
            });
          }
          continue;
        }
        hits.push({
          path: pathLabel,
          entry: normalizeOptionalString(String(entry)) ?? "",
          kind: isTelegramGroupReference(entry) ? "groupReference" : "sender",
        });
      }
    }
  }
  return hits;
}

function collectTelegramInvalidAllowFromWarnings(params: {
  hits: TelegramAllowFromInvalidHit[];
  doctorFixCommand: string;
}): string[] {
  const warnings: string[] = [];
  const senders = params.hits.filter((hit) => hit.kind === "sender");
  if (senders.length > 0) {
    const sampleEntry = sanitizeForLog(senders[0]?.entry ?? "@");
    warnings.push(
      `- Telegram allowFrom contains ${senders.length} invalid sender ${senders.length === 1 ? "entry" : "entries"} (e.g. ${sampleEntry}); Telegram authorization requires positive numeric sender user IDs.`,
      `- Run "${params.doctorFixCommand}" to auto-resolve @username entries to numeric IDs (requires a Telegram bot token). Move negative chat IDs under channels.telegram.groups instead of allowFrom.`,
    );
  }
  return [...warnings, ...collectTelegramGroupWarnings(params.hits)];
}

function collectTelegramGroupWarnings(hits: TelegramAllowFromInvalidHit[]): string[] {
  const warnings: string[] = [];
  const references = hits.filter((hit) => hit.kind === "groupReference");
  if (references.length > 0) {
    const summary =
      references.length === 1
        ? "an invalid sender group"
        : `${references.length} invalid sender groups`;
    const examples = references
      .slice(0, 5)
      .map((hit) => sanitizeForLog(hit.entry))
      .join(", ");
    warnings.push(
      `- Telegram allowFrom references ${summary} (${examples}). Check the group names or define the missing message.senders groups in accessGroups.`,
    );
  }
  const member = hits.find((hit) => hit.kind === "groupMember");
  if (member) {
    warnings.push(
      `- ${sanitizeForLog(member.path)} contains an invalid sender entry (e.g. ${sanitizeForLog(member.entry)}); use positive numeric Telegram user IDs.`,
    );
  }
  return warnings;
}

function scanTelegramBotEndpointApiRoots(cfg: OpenClawConfig): TelegramApiRootBotEndpointHit[] {
  const hits: TelegramApiRootBotEndpointHit[] = [];
  for (const scope of collectChannelAccountScopes({ cfg, channelId: "telegram" })) {
    const value = scope.account.apiRoot;
    if (typeof value !== "string" || !hasTelegramBotEndpointApiRoot(value)) {
      continue;
    }
    const url = new URL(value.trim());
    const segments = url.pathname.split("/").filter(Boolean);
    segments.pop();
    url.pathname = segments.length > 0 ? `/${segments.join("/")}` : "/";
    url.search = "";
    url.hash = "";
    hits.push({
      path: `${scope.prefix}.apiRoot`,
      pathSegments: [...scope.pathSegments, "apiRoot"],
      normalized: url.toString().replace(/\/+$/u, ""),
    });
  }
  return hits;
}

function collectTelegramApiRootWarnings(params: {
  hits: TelegramApiRootBotEndpointHit[];
  doctorFixCommand: string;
}): string[] {
  if (params.hits.length === 0) {
    return [];
  }
  const samplePath = sanitizeForLog(params.hits[0]?.path ?? "channels.telegram.apiRoot");
  return [
    `- ${samplePath} points at a full Telegram bot endpoint; apiRoot must be the Bot API root only. Telegram refuses this value until it is repaired.`,
    `- Run "${params.doctorFixCommand}" to remove the trailing /bot<TOKEN> path from Telegram apiRoot.`,
  ];
}

function formatTelegramAccountConfigPath(cfg: OpenClawConfig, accountId: string): string {
  const telegram = asObjectRecord((cfg.channels as Record<string, unknown> | undefined)?.telegram);
  const accounts = asObjectRecord(telegram?.accounts);
  if (!accounts || Object.keys(accounts).length === 0) {
    return "channels.telegram";
  }
  return accountId === "default" ? "channels.telegram" : `channels.telegram.accounts.${accountId}`;
}

function collectTelegramSelectedQuoteToolProgressWarnings(cfg: OpenClawConfig): string[] {
  if (!asObjectRecord((cfg.channels as Record<string, unknown> | undefined)?.telegram)) {
    return [];
  }
  for (const accountId of listTelegramAccountIds(cfg)) {
    const account = mergeTelegramAccountConfig(cfg, accountId);
    const replyToMode = account.replyToMode ?? "off";
    if (replyToMode === "off") {
      continue;
    }
    const streamMode = resolveTelegramPreviewStreamMode(account);
    if (streamMode === "off") {
      continue;
    }
    const blockStreamingEnabled = resolveChannelStreamingBlockEnabled(account, {
      previewAvailable: true,
      blockStreamingDefault: cfg.agents?.defaults?.blockStreamingDefault,
    });
    if (
      blockStreamingEnabled ||
      !resolveChannelStreamingPreviewToolProgress(account, streamMode !== "progress", streamMode)
    ) {
      continue;
    }
    const path = formatTelegramAccountConfigPath(cfg, accountId);
    const toolProgressSection = streamMode === "progress" ? "progress" : "preview";
    return [
      `- ${sanitizeForLog(path)} has replyToMode: "${sanitizeForLog(replyToMode)}" while Telegram preview tool-progress is enabled. Telegram selected quote replies must send the final answer through the native quote-reply path, so those turns skip the short "Working" tool-progress preview. Current-message replies without selected quote text still keep preview streaming.`,
      `- Set replyToMode: "off" when tool-progress preview matters more than native quote replies, or set streaming.${toolProgressSection}.toolProgress: false to keep quote replies and silence this warning.`,
    ];
  }
  return [];
}

function maybeRepairTelegramApiRoots(cfg: OpenClawConfig): {
  config: OpenClawConfig;
  changes: string[];
} {
  const hits = scanTelegramBotEndpointApiRoots(cfg);
  if (hits.length === 0) {
    return { config: cfg, changes: [] };
  }

  const next = structuredClone(cfg);
  for (const { pathSegments: path, normalized } of hits) {
    let target: Record<string, unknown> | null = next as Record<string, unknown>;
    for (const segment of path.slice(0, -1)) {
      target = asObjectRecord(target?.[segment]);
      if (!target) {
        break;
      }
    }
    if (target) {
      target[path[path.length - 1] ?? "apiRoot"] = normalized;
    }
  }
  return {
    config: next,
    changes: hits.map(
      (hit) => `- ${sanitizeForLog(hit.path)}: removed trailing /bot<TOKEN> from Telegram apiRoot.`,
    ),
  };
}

function collectTelegramMissingEnvTokenWarnings(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): string[] {
  if (resolveDefaultTelegramAccountId(params.cfg) !== "default") {
    return [];
  }
  const account = inspectTelegramAccount({
    cfg: params.cfg,
    accountId: "default",
    envToken: params.env?.TELEGRAM_BOT_TOKEN ?? "",
  });
  if (!account.enabled || account.tokenStatus !== "missing" || account.tokenSource !== "none") {
    return [];
  }
  return [
    "- channels.telegram: default account has no available bot token, and TELEGRAM_BOT_TOKEN is absent in this doctor environment. After migration, verify TELEGRAM_BOT_TOKEN is present in the state-dir .env or configure channels.telegram.botToken / channels.telegram.accounts.default.botToken as a SecretRef.",
  ];
}

function repairTelegramTextAllowFrom(source: OpenClawConfig) {
  const cfg = structuredClone(source);
  const changes: string[] = [];
  for (const { prefix, account } of collectChannelAccountScopes({ cfg, channelId: "telegram" })) {
    for (const { pathLabel, holder, key } of collectTelegramAllowFromLists(prefix, account)) {
      const entry = normalizeTelegramAllowFromEntry(holder[key]);
      if (isNumericTelegramSenderUserId(entry)) {
        holder[key] = [entry];
        changes.push(
          `- ${sanitizeForLog(pathLabel)}: changed a single value to a list with one entry.`,
        );
      }
    }
  }
  return { config: changes.length > 0 ? cfg : source, changes };
}

async function repairTelegramConfig(params: { cfg: OpenClawConfig }): Promise<{
  config: OpenClawConfig;
  changes: string[];
  warnings?: string[];
}> {
  const apiRootRepair = maybeRepairTelegramApiRoots(params.cfg);
  const textRepair = repairTelegramTextAllowFrom(apiRootRepair.config);
  const hits = scanTelegramInvalidAllowFromEntries(textRepair.config);
  const warnings = collectTelegramGroupWarnings(hits);
  const allowFromRepair = await maybeRepairTelegramAllowFromUsernames(
    textRepair.config,
    hits.filter((hit) => hit.kind === "sender"),
    warnings,
  );
  return {
    config: allowFromRepair.config,
    changes: [...apiRootRepair.changes, ...textRepair.changes, ...allowFromRepair.changes],
    ...(warnings.length ? { warnings } : {}),
  };
}

async function maybeRepairTelegramAllowFromUsernames(
  cfg: OpenClawConfig,
  hits: TelegramAllowFromInvalidHit[],
  warnings: string[],
): Promise<{
  config: OpenClawConfig;
  changes: string[];
}> {
  if (hits.length === 0) {
    return { config: cfg, changes: [] };
  }

  const usernameHits = hits.filter((hit) => {
    const normalized = normalizeTelegramAllowFromEntry(hit.entry);
    return normalized.length > 0 && !/\s/.test(normalized) && !normalized.startsWith("-");
  });

  if (usernameHits.length === 0) {
    return {
      config: cfg,
      changes: hits
        .slice(0, 5)
        .map(
          (hit) =>
            `- ${sanitizeForLog(hit.path)}: invalid sender entry ${sanitizeForLog(hit.entry)}; allowFrom requires positive numeric Telegram user IDs. Move group chat IDs under channels.telegram.groups.`,
        ),
    };
  }

  const { getChannelsCommandSecretTargetIds, resolveCommandSecretRefsViaGateway } =
    await import("openclaw/plugin-sdk/runtime");

  const { resolvedConfig } = await resolveCommandSecretRefsViaGateway({
    config: cfg,
    commandName: "doctor --fix",
    targetIds: getChannelsCommandSecretTargetIds(),
    mode: "read_only_status",
  });

  const tokenResolutionWarnings: string[] = [];
  const resolverAccountIds: string[] = [];
  let sawConfiguredUnavailableToken = false;
  for (const accountId of listTelegramAccountIds(resolvedConfig)) {
    let inspected: ReturnType<typeof inspectTelegramAccount>;
    try {
      inspected = inspectTelegramAccount({ cfg: resolvedConfig, accountId });
    } catch (error) {
      tokenResolutionWarnings.push(
        `- Telegram account ${accountId}: failed to inspect bot token (${formatErrorMessage(error)}).`,
      );
      continue;
    }
    if (inspected.tokenStatus === "configured_unavailable") {
      sawConfiguredUnavailableToken = true;
      tokenResolutionWarnings.push(
        `- Telegram account ${accountId}: failed to inspect bot token (configured but unavailable in this command path).`,
      );
    }
    const token =
      inspected.tokenSource === "none" ? "" : (normalizeOptionalString(inspected.token) ?? "");
    if (token) {
      resolverAccountIds.push(accountId);
    }
  }

  if (resolverAccountIds.length === 0) {
    return {
      config: cfg,
      changes: [
        ...tokenResolutionWarnings,
        sawConfiguredUnavailableToken
          ? "- Telegram allowFrom contains @username entries, but configured Telegram bot credentials are unavailable in this command path; cannot auto-resolve."
          : "- Telegram allowFrom contains @username entries, but no Telegram bot token is available in this command path; cannot auto-resolve.",
      ],
    };
  }
  const resolveUserId = async (normalized: string): Promise<string | null> => {
    if (/\s/.test(normalized)) {
      return null;
    }
    const username = normalized.startsWith("@") ? normalized : `@${normalized}`;
    for (const accountId of resolverAccountIds) {
      try {
        const account = resolveTelegramAccount({ cfg: resolvedConfig, accountId });
        const token = account.token.trim();
        if (!token) {
          continue;
        }
        const id = await lookupTelegramChatId({
          cfg: resolvedConfig,
          token,
          chatId: username,
          network: account.config.network,
          signal: undefined,
        });
        if (id) {
          return id;
        }
      } catch {}
    }
    return null;
  };

  const next = structuredClone(cfg);
  const changes: string[] = [];

  const repairList = async (pathLabel: string, holder: Record<string, unknown>, key: string) => {
    const raw = holder[key];
    if (!Array.isArray(raw)) {
      return;
    }
    const out = new Map<string, string>();
    const replaced: Array<{ from: string; to: string }> = [];
    for (const entry of raw) {
      const normalized = normalizeTelegramAllowFromEntry(entry);
      if (!normalized) {
        continue;
      }
      let output = normalized === "*" ? String(entry).trim() : normalized;
      if (normalized !== "*" && !isNumericTelegramSenderUserId(normalized)) {
        const id = isTelegramGroupReference(entry) ? null : await resolveUserId(normalized);
        const resolved = id && isNumericTelegramSenderUserId(id) ? id : null;
        if (!resolved && !isTelegramGroupReference(entry)) {
          warnings.push(
            `- ${sanitizeForLog(pathLabel)}: left ${sanitizeForLog(String(entry))} unchanged; Doctor couldn't confirm a person for it. Use a numeric user ID, or run Doctor again if Telegram wasn't reachable.`,
          );
        }
        output = resolved || (normalizeOptionalString(String(entry)) ?? "");
        if (resolved) {
          replaced.push({ from: normalizeOptionalString(String(entry)) ?? "", to: resolved });
        }
      }
      const keyValue = normalizeOptionalString(output) ?? "";
      if (keyValue && !out.has(keyValue)) {
        out.set(keyValue, output);
      }
    }
    holder[key] = [...out.values()];
    for (const replacement of replaced.slice(0, 5)) {
      changes.push(
        `- ${sanitizeForLog(pathLabel)}: resolved ${sanitizeForLog(replacement.from)} -> ${sanitizeForLog(replacement.to)}`,
      );
    }
    if (replaced.length > 5) {
      changes.push(
        `- ${sanitizeForLog(pathLabel)}: resolved ${replaced.length - 5} more @username entries`,
      );
    }
  };

  for (const scope of collectChannelAccountScopes({ cfg: next, channelId: "telegram" })) {
    for (const ref of collectTelegramAllowFromLists(scope.prefix, scope.account)) {
      await repairList(ref.pathLabel, ref.holder, ref.key);
    }
  }

  if (changes.length === 0) {
    return { config: cfg, changes: [] };
  }
  return { config: next, changes };
}

function hasConfiguredGroups(account: DoctorAccountRecord, parent?: DoctorAccountRecord): boolean {
  const groups = asObjectRecord(account.groups) ?? asObjectRecord(parent?.groups);
  return Boolean(groups) && Object.keys(groups ?? {}).length > 0;
}

function collectTelegramGroupPolicyWarnings(params: {
  account: DoctorAccountRecord;
  prefix: string;
  effectiveAllowFrom?: DoctorAllowFromList;
  dmPolicy?: string;
  parent?: DoctorAccountRecord;
}): string[] {
  if (!hasConfiguredGroups(params.account, params.parent)) {
    const effectiveDmPolicy = params.dmPolicy ?? "pairing";
    const dmSetupLine =
      effectiveDmPolicy === "pairing"
        ? "DMs use pairing mode, so new senders must start a chat and be approved before regular messages are accepted."
        : effectiveDmPolicy === "allowlist"
          ? `DMs use allowlist mode, so only sender IDs in ${params.prefix}.allowFrom are accepted.`
          : effectiveDmPolicy === "open"
            ? "DMs are open."
            : "DMs are disabled.";
    return [
      `- ${params.prefix}: Telegram is in first-time setup mode. ${dmSetupLine} Group messages stay blocked until you add allowed chats under ${params.prefix}.groups (and optional sender IDs under ${params.prefix}.groupAllowFrom), or set ${params.prefix}.groupPolicy to "open" if you want broad group access.`,
    ];
  }

  const rawGroupAllowFrom =
    (params.account.groupAllowFrom as DoctorAllowFromList | undefined) ??
    (params.parent?.groupAllowFrom as DoctorAllowFromList | undefined);
  const groupAllowFrom = hasAllowFromEntries(rawGroupAllowFrom) ? rawGroupAllowFrom : undefined;
  const effectiveGroupAllowFrom = groupAllowFrom ?? params.effectiveAllowFrom;
  if (hasAllowFromEntries(effectiveGroupAllowFrom)) {
    return [];
  }

  return [
    `- ${params.prefix}.groupPolicy is "allowlist" but groupAllowFrom (and allowFrom) is empty — all group messages will be silently dropped. Add sender IDs to ${params.prefix}.groupAllowFrom or ${params.prefix}.allowFrom, or set ${params.prefix}.groupPolicy to "open".`,
  ];
}

function collectTelegramEmptyAllowlistExtraWarnings(
  params: ChannelDoctorEmptyAllowlistAccountContext,
): string[] {
  const account = params.account as DoctorAccountRecord;
  const parent = params.parent as DoctorAccountRecord | undefined;
  return params.channelName === "telegram" &&
    ((account.groupPolicy as string | undefined) ??
      (parent?.groupPolicy as string | undefined) ??
      undefined) === "allowlist"
    ? collectTelegramGroupPolicyWarnings({
        account,
        dmPolicy: params.dmPolicy,
        effectiveAllowFrom: params.effectiveAllowFrom as DoctorAllowFromList | undefined,
        parent,
        prefix: params.prefix,
      })
    : [];
}

export const telegramDoctor: ChannelDoctorAdapter = {
  legacyConfigRules: TELEGRAM_LEGACY_CONFIG_RULES,
  normalizeCompatibilityConfig: normalizeTelegramCompatibilityConfig,
  collectPreviewWarnings: ({ cfg, doctorFixCommand, env }) => [
    ...collectTelegramMissingEnvTokenWarnings({ cfg, env }),
    ...collectTelegramMalformedGroupsWarnings({
      cfg,
      doctorFixCommand,
    }),
    ...collectTelegramInvalidAllowFromWarnings({
      hits: scanTelegramInvalidAllowFromEntries(cfg),
      doctorFixCommand,
    }),
    ...collectTelegramApiRootWarnings({
      hits: scanTelegramBotEndpointApiRoots(cfg),
      doctorFixCommand,
    }),
    ...collectTelegramSelectedQuoteToolProgressWarnings(cfg),
  ],
  runConfigSequence: ({ cfg, env }) => {
    const infoNotes: string[] = [];
    const warningNotes: string[] = [];
    const accountIds = cfg.channels?.telegram?.enabled === false ? [] : listTelegramAccountIds(cfg);
    for (const accountId of accountIds) {
      const config = mergeTelegramAccountConfig(cfg, accountId);
      if (config.enabled === false || !config.webhookUrl) {
        continue;
      }
      const legacyListener = resolveTelegramLegacyWebhookListener(config.legacyWebhook);
      const path = config.webhookPath ?? DEFAULT_TELEGRAM_WEBHOOK_PATH;
      const pathConflict = resolveTelegramWebhookPathConflict(path);
      if (pathConflict) {
        warningNotes.push(
          `Telegram account "${accountId}" resolves webhookPath to ${path}, which ${pathConflict.message}. Set webhookPath to /telegram-webhook and update webhookUrl or its reverse-proxy mapping. ${legacyListener && pathConflict.kind !== "health" ? "The legacy listener remains available; verify delivery on the new route before setting legacyWebhook: false." : "This account cannot start until its webhook path is changed."}`,
        );
        continue;
      }
      const destination = `Gateway port ${resolveGatewayPort(cfg, env)}${path}`;
      infoNotes.push(
        legacyListener
          ? `Telegram account "${accountId}": legacy listener ${legacyListener.host}:${legacyListener.port} forwards to ${destination}. Move the reverse proxy for ${config.webhookUrl} to that Gateway route, verify delivery, then set legacyWebhook: false to disable legacy forwarding for this account.`
          : `Telegram account "${accountId}": no legacy listener is configured. The advertised webhook URL must reach ${destination}.`,
      );
    }
    return { changeNotes: [], infoNotes, warningNotes };
  },
  repairConfig: repairTelegramConfig,
  collectEmptyAllowlistExtraWarnings: collectTelegramEmptyAllowlistExtraWarnings,
  shouldSkipDefaultEmptyGroupAllowlistWarning: (params) => params.channelName === "telegram",
};
