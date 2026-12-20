import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  readConfigFileSnapshotForWrite,
  replaceConfigFile,
} from "openclaw/plugin-sdk/config-mutation";
import {
  loadCronStore,
  prepareCronDeliveryTargetGuard,
  resolveCronStorePathAsync,
  saveCronStore,
} from "openclaw/plugin-sdk/cron-store-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { listTelegramAccountIds, mergeTelegramAccountConfig } from "./account-config.js";
import { telegramApiEndpointId } from "./api-root.js";
import { telegramMessagingTargetsMatch } from "./normalize.js";
import { parseTelegramOutboundThread } from "./outbound-params.js";
import {
  normalizeTelegramChatId,
  normalizeTelegramLookupTarget,
  parseTelegramTarget,
  replaceTelegramTargetChatId,
} from "./targets.js";

const writebackLogger = createSubsystemLogger("telegram/target-writeback");
const TELEGRAM_ADMIN_SCOPE = "operator.admin";

type ConfirmedTelegramAccount = { accountId: string; apiRoot: string | undefined };

function resolveWritebackScope(cfg: OpenClawConfig, source: ConfirmedTelegramAccount) {
  const telegram = cfg.channels?.telegram;
  const accountIds = listTelegramAccountIds(cfg);
  if (!telegram || !accountIds.includes(source.accountId)) {
    return undefined;
  }
  const endpoint = telegramApiEndpointId(source.apiRoot);
  const sameServer = (apiRoot?: string) => telegramApiEndpointId(apiRoot) === endpoint;
  if (!sameServer(mergeTelegramAccountConfig(cfg, source.accountId).apiRoot)) {
    return undefined;
  }

  // A shared default also routes accounts with their own server but no default.
  // Scheduled delivery and failure alerts can reuse a target under another account.
  const defaults = [];
  let shared = sameServer(telegram.apiRoot);
  for (const account of Object.values(telegram.accounts ?? {})) {
    if (sameServer(account.apiRoot ?? telegram.apiRoot)) {
      defaults.push(account);
    } else if (account.defaultTo === undefined) {
      shared = false;
    }
  }
  if (shared) {
    defaults.push(telegram);
  }
  const cron = accountIds.every((id) => sameServer(mergeTelegramAccountConfig(cfg, id).apiRoot))
    ? accountIds
    : undefined;
  return { defaults, cron };
}

export async function maybePersistResolvedTelegramTarget(
  params: ConfirmedTelegramAccount & {
    rawTarget: string;
    resolvedChatId: string;
    messageThreadId?: number;
    directMessagesTopicId?: number;
    verbose?: boolean;
    gatewayClientScopes?: readonly string[];
    trustedInternalWriteback?: boolean;
  },
): Promise<void> {
  const raw = params.rawTarget.trim();
  if (!raw) {
    return;
  }
  const resolvedChatId = params.resolvedChatId;
  const parsed = parseTelegramTarget(raw);
  if (normalizeTelegramChatId(parsed.chatId) || !normalizeTelegramLookupTarget(parsed.chatId)) {
    return;
  }
  const matchesSource = (value: unknown) =>
    (typeof value === "string" || typeof value === "number") &&
    telegramMessagingTargetsMatch(String(value).trim(), raw);
  const matchesThread = (threadId?: string | number) => {
    let topic = parsed.messageThreadId;
    if (threadId !== undefined) {
      const { messageThreadId, expectedThreadChatId } = parseTelegramOutboundThread(threadId);
      if (
        !messageThreadId ||
        messageThreadId < 0 ||
        (expectedThreadChatId !== undefined && expectedThreadChatId !== resolvedChatId) ||
        parsed.directMessagesTopicId !== undefined ||
        (topic !== undefined && topic !== messageThreadId)
      ) {
        return false;
      }
      topic = messageThreadId;
    }
    return (
      topic === params.messageThreadId &&
      parsed.directMessagesTopicId === params.directMessagesTopicId
    );
  };
  const resolvedTarget = replaceTelegramTargetChatId(raw, resolvedChatId);
  const hasGatewayAdminScope = params.gatewayClientScopes?.includes(TELEGRAM_ADMIN_SCOPE) === true;
  const trustedInternalWriteback =
    params.gatewayClientScopes === undefined && params.trustedInternalWriteback === true;
  if (!hasGatewayAdminScope && !trustedInternalWriteback) {
    writebackLogger.warn(
      `skipping Telegram target writeback for ${raw} because gateway caller is missing ${TELEGRAM_ADMIN_SCOPE}`,
    );
    return;
  }

  try {
    const { snapshot, writeOptions } = await readConfigFileSnapshotForWrite();
    if (!snapshot.valid || !snapshot.hash) {
      return;
    }
    const nextConfig = structuredClone(snapshot.runtimeConfig);
    const scope = resolveWritebackScope(nextConfig, params);
    if (!scope) {
      return;
    }
    let configChanged = false;
    for (const holder of scope.defaults) {
      if (matchesSource(holder.defaultTo) && matchesThread()) {
        holder.defaultTo = resolvedTarget;
        configChanged = true;
      }
    }
    if (configChanged) {
      // Let the config writer reread under lock and reject a concurrent edit, including an include.
      await replaceConfigFile({
        nextConfig,
        baseHash: snapshot.hash,
        writeOptions,
        afterWrite: { mode: "auto" },
      });
      if (params.verbose) {
        writebackLogger.warn(`resolved Telegram defaultTo target ${raw} -> ${resolvedTarget}`);
      }
    }
  } catch (err) {
    if (params.verbose) {
      writebackLogger.warn(`failed to persist Telegram defaultTo target ${raw}: ${String(err)}`);
    }
  }

  try {
    const storePath = await resolveCronStorePathAsync();
    const previous = await loadCronStore(storePath);
    const store = structuredClone(previous);
    const matching = store.jobs.filter(
      ({ delivery }) => delivery?.channel === "telegram" && matchesSource(delivery.to),
    );
    if (!matching.length) {
      return;
    }

    // Config can change while loading the schedule, even after a successful default write.
    const { snapshot } = await readConfigFileSnapshotForWrite();
    const accounts = snapshot.valid && resolveWritebackScope(snapshot.runtimeConfig, params)?.cron;
    if (!accounts) {
      return;
    }
    const canReplace = await prepareCronDeliveryTargetGuard(snapshot.runtimeConfig, accounts);
    let cronChanged = false;
    for (const job of matching) {
      if (job.delivery && canReplace(job, resolvedTarget, matchesThread)) {
        job.delivery.to = resolvedTarget;
        cronChanged = true;
      }
    }
    if (cronChanged) {
      await saveCronStore(storePath, store, { previous });
      if (params.verbose) {
        writebackLogger.warn(`resolved Telegram cron delivery target ${raw} -> ${resolvedTarget}`);
      }
    }
  } catch (err) {
    if (params.verbose) {
      writebackLogger.warn(`failed to persist Telegram cron target ${raw}: ${String(err)}`);
    }
  }
}
