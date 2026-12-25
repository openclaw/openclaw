import type { Bot } from "grammy";
import type { LanguageCode } from "grammy/types";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import {
  asOptionalObjectRecord,
  normalizeOptionalString,
  readStringField,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateCodePoints } from "openclaw/plugin-sdk/text-utility-runtime";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import {
  getProcessKnownTelegramMenuLocales,
  persistTelegramMenuLocaleLedger,
  readTelegramMenuLocaleLedger,
  resolveTelegramMenuRemoteOwner,
} from "./bot-native-command-menu-state.js";
import { normalizeTelegramCommandName, TELEGRAM_COMMAND_NAME_PATTERN } from "./command-config.js";

const TELEGRAM_MAX_COMMANDS = 100;
const TELEGRAM_TOTAL_COMMAND_TEXT_BUDGET = 5700;
const TELEGRAM_COMMAND_RETRY_RATIO = 0.8;
const TELEGRAM_MAX_COMMAND_DESCRIPTION_LENGTH = 256;

export type TelegramMenuCommand = {
  command: string;
  description: string;
};

type TelegramPluginCommandSpec = {
  name: unknown;
  description: unknown;
};

type TelegramSelectedPluginMenuCommand<TSpec extends TelegramPluginCommandSpec> =
  TelegramMenuCommand & { spec: TSpec };

const TELEGRAM_COMMAND_MENU_SCOPES = [undefined, "all_group_chats"] as const;

const syncedCommandMenus = new Map<string, string>();
function countTelegramCommandText(value: string): number {
  return Array.from(value).length;
}

function truncateTelegramCommandText(value: string, maxLength: number): string {
  const prefix = truncateCodePoints(value, maxLength);
  if (prefix === value) {
    return prefix;
  }
  return maxLength > 1 ? `${truncateCodePoints(prefix, maxLength - 1)}…` : prefix;
}

function fitTelegramCommandsWithinTextBudget(commands: TelegramMenuCommand[]) {
  let commandCount = 0;
  let commandNameChars = 0;
  for (const { command } of commands) {
    const nameChars = countTelegramCommandText(command);
    if (commandNameChars + nameChars + commandCount + 1 > TELEGRAM_TOTAL_COMMAND_TEXT_BUDGET) {
      break;
    }
    commandNameChars += nameChars;
    commandCount += 1;
  }
  const descriptionCap = Math.min(
    TELEGRAM_MAX_COMMAND_DESCRIPTION_LENGTH,
    Math.floor((TELEGRAM_TOTAL_COMMAND_TEXT_BUDGET - commandNameChars) / commandCount),
  );
  let descriptionTrimmed = false;
  const fittedCommands = commands.slice(0, commandCount).map((command) => {
    const description = truncateTelegramCommandText(command.description, descriptionCap);
    if (description !== command.description) {
      descriptionTrimmed = true;
      return Object.assign({}, command, { description });
    }
    return command;
  });
  return {
    commands: fittedCommands,
    descriptionTrimmed,
    textBudgetDropCount: commands.length - fittedCommands.length,
  };
}

function isBotCommandsTooMuchError(err: unknown): boolean {
  const pattern = /\bBOT_COMMANDS_TOO_MUCH\b/i;
  if (typeof err === "string") {
    return pattern.test(err);
  }
  const record = asOptionalObjectRecord(err);
  return (["description", "message"] as const).some((key) => {
    const text = record && key in record ? readStringField(record, key) : undefined;
    return text !== undefined && pattern.test(text);
  });
}

export function buildPluginTelegramMenuCommands<TSpec extends TelegramPluginCommandSpec>(params: {
  specs: readonly TSpec[];
  existingCommands: Set<string>;
}) {
  const { specs, existingCommands } = params;
  const selectedCommands: TelegramSelectedPluginMenuCommand<TSpec>[] = [];
  const issues: string[] = [];
  const pluginCommandNames = new Set<string>();

  const sortedSpecs = specs
    .map((spec) => {
      const rawName = typeof spec.name === "string" ? spec.name : "";
      return {
        spec,
        rawName,
        normalized: normalizeTelegramCommandName(rawName),
      };
    })
    .toSorted((a, b) => {
      if (a.normalized !== b.normalized) {
        return a.normalized < b.normalized ? -1 : 1;
      }
      const aExact = a.rawName.trim().toLowerCase() === a.normalized;
      const bExact = b.rawName.trim().toLowerCase() === b.normalized;
      if (aExact !== bExact) {
        return aExact ? -1 : 1;
      }
      return a.rawName < b.rawName ? -1 : a.rawName > b.rawName ? 1 : 0;
    });

  for (const { spec, rawName, normalized } of sortedSpecs) {
    if (!normalized || !TELEGRAM_COMMAND_NAME_PATTERN.test(normalized)) {
      const invalidName = rawName.trim() ? rawName : "<unknown>";
      issues.push(
        `Plugin command "/${invalidName}" is invalid for Telegram (use a-z, 0-9, underscore; max 32 chars).`,
      );
      continue;
    }
    const description = normalizeOptionalString(spec.description) ?? "";
    if (!description) {
      issues.push(`Plugin command "/${normalized}" is missing a description.`);
      continue;
    }
    if (existingCommands.has(normalized)) {
      if (pluginCommandNames.has(normalized)) {
        issues.push(`Plugin command "/${normalized}" is duplicated.`);
      } else {
        issues.push(`Plugin command "/${normalized}" conflicts with an existing Telegram command.`);
      }
      continue;
    }
    pluginCommandNames.add(normalized);
    existingCommands.add(normalized);
    selectedCommands.push({ command: normalized, description, spec });
  }

  return { selectedCommands, issues };
}

export function buildCappedTelegramMenuCommands(
  customCommands: TelegramMenuCommand[],
  builtinCommands: TelegramMenuCommand[],
) {
  const isSkillPicker = ({ command }: TelegramMenuCommand) => command === "skill";
  const allCommands =
    customCommands.length + builtinCommands.length > TELEGRAM_MAX_COMMANDS
      ? [
          ...builtinCommands.filter(isSkillPicker),
          ...customCommands,
          ...builtinCommands.filter((command) => !isSkillPicker(command)),
        ]
      : [...customCommands, ...builtinCommands];
  const cappedCommands = allCommands.slice(0, TELEGRAM_MAX_COMMANDS);
  const needsFitting =
    cappedCommands.some(
      ({ description }) =>
        countTelegramCommandText(description) > TELEGRAM_MAX_COMMAND_DESCRIPTION_LENGTH,
    ) ||
    cappedCommands.reduce(
      (total, { command, description }) =>
        total + countTelegramCommandText(command) + countTelegramCommandText(description),
      0,
    ) > TELEGRAM_TOTAL_COMMAND_TEXT_BUDGET;
  const fitted = needsFitting
    ? fitTelegramCommandsWithinTextBudget(cappedCommands)
    : { commands: cappedCommands, descriptionTrimmed: false, textBudgetDropCount: 0 };
  return {
    commandsToRegister: fitted.commands,
    totalCommands: allCommands.length,
    maxCommands: TELEGRAM_MAX_COMMANDS,
    overflowCount: Math.max(0, allCommands.length - TELEGRAM_MAX_COMMANDS),
    maxTotalChars: TELEGRAM_TOTAL_COMMAND_TEXT_BUDGET,
    descriptionTrimmed: fitted.descriptionTrimmed,
    textBudgetDropCount: fitted.textBudgetDropCount,
  };
}

async function applyTelegramMenuCommandsForScopes(params: {
  bot: Bot;
  runtime: RuntimeEnv;
  commands?: TelegramMenuCommand[];
  clearPrivateChats?: boolean;
  languageCode?: LanguageCode;
  shouldLog?: (err: unknown) => boolean;
}): Promise<boolean> {
  const { bot, runtime, languageCode, shouldLog } = params;
  const commands = params.commands?.map(({ command, description }) => ({ command, description }));
  const operation = commands ? "setMyCommands" : "deleteMyCommands";
  let allCleared = true;
  const scopes = params.clearPrivateChats
    ? [...TELEGRAM_COMMAND_MENU_SCOPES, "all_private_chats" as const]
    : TELEGRAM_COMMAND_MENU_SCOPES;
  for (const scope of scopes) {
    const options =
      scope || languageCode
        ? {
            ...(scope ? { scope: { type: scope } } : {}),
            ...(languageCode ? { language_code: languageCode } : {}),
          }
        : undefined;
    const scopedOperation = scope ? `${operation}(${scope})` : operation;
    const task = withTelegramApiErrorLogging({
      operation: languageCode ? `${scopedOperation}(${languageCode})` : scopedOperation,
      runtime,
      shouldLog,
      fn: () => {
        if (commands) {
          return options
            ? bot.api.setMyCommands(commands, options)
            : bot.api.setMyCommands(commands);
        }
        return options ? bot.api.deleteMyCommands(options) : bot.api.deleteMyCommands();
      },
    });
    if (commands) {
      await task;
    } else {
      const cleared = await task.then(() => true).catch(() => false);
      allCleared &&= cleared;
    }
  }
  return allCleared;
}

export async function syncTelegramMenuCommands(params: {
  bot: Bot;
  runtime: RuntimeEnv;
  commandsToRegister: TelegramMenuCommand[];
  accountId?: string;
  botId?: number;
  botToken?: string;
}): Promise<void> {
  const { bot, runtime, commandsToRegister } = params;
  const owner = resolveTelegramMenuRemoteOwner(params);
  try {
    const currentMenu = JSON.stringify(commandsToRegister);
    if (syncedCommandMenus.get(owner.hashKey) === currentMenu) {
      return;
    }

    const processLocales = getProcessKnownTelegramMenuLocales(owner.queueKey);
    const ledgerRead = owner.botId
      ? await readTelegramMenuLocaleLedger({ botId: owner.botId, runtime })
      : null;
    if (owner.botId && !ledgerRead) {
      return;
    }
    const trackedLocales = new Set<LanguageCode>([
      ...processLocales,
      ...(ledgerRead?.value?.languageCodes ?? []),
    ]);

    const neutralCleared = await applyTelegramMenuCommandsForScopes({
      bot,
      runtime,
      clearPrivateChats: commandsToRegister.length > 0,
    });
    const unclearedLocales = new Set<LanguageCode>();
    for (const languageCode of [...trackedLocales].toSorted()) {
      const cleared = await applyTelegramMenuCommandsForScopes({
        bot,
        runtime,
        languageCode,
      });
      if (!cleared) {
        unclearedLocales.add(languageCode);
      }
    }
    processLocales.clear();
    for (const languageCode of unclearedLocales) {
      processLocales.add(languageCode);
    }

    let ledgerComplete = true;
    if (owner.botId && ledgerRead) {
      try {
        await persistTelegramMenuLocaleLedger({
          botId: owner.botId,
          read: ledgerRead,
          languageCodes: [...unclearedLocales].toSorted(),
        });
      } catch (error) {
        ledgerComplete = false;
        runtime.error?.(
          `Telegram command menu locale ledger write failed for bot ${owner.botId}: ${String(error)}`,
        );
      }
    }

    const recordSuccess = () => {
      if (neutralCleared && unclearedLocales.size === 0 && ledgerComplete) {
        syncedCommandMenus.set(owner.hashKey, currentMenu);
      } else {
        runtime.log?.(
          "telegram: command menu cleanup incomplete; the next start will retry the cleanup",
        );
      }
    };

    if (commandsToRegister.length === 0) {
      recordSuccess();
      return;
    }

    let retryCommands = commandsToRegister;
    const initialCommandCount = commandsToRegister.length;
    while (true) {
      try {
        await applyTelegramMenuCommandsForScopes({
          bot,
          runtime,
          commands: retryCommands,
          shouldLog: (err) => !isBotCommandsTooMuchError(err),
        });
        if (retryCommands.length < initialCommandCount) {
          runtime.log?.(
            `Telegram accepted ${retryCommands.length} commands after BOT_COMMANDS_TOO_MUCH ` +
              `(started with ${initialCommandCount}; omitted ${initialCommandCount - retryCommands.length}). ` +
              "Reduce custom commands to expose more menu entries.",
          );
        }
        break;
      } catch (err) {
        if (!isBotCommandsTooMuchError(err)) {
          throw err;
        }
        const reducedCount = Math.floor(retryCommands.length * TELEGRAM_COMMAND_RETRY_RATIO);
        const nextCommands = commandsToRegister.slice(0, reducedCount);
        if (reducedCount <= 0 || nextCommands.length === 0) {
          runtime.error?.(
            "Telegram rejected native command registration (BOT_COMMANDS_TOO_MUCH); leaving menu empty. Reduce commands or disable channels.telegram.commands.native.",
          );
          return;
        }
        runtime.log?.(
          `Telegram rejected ${retryCommands.length} commands (BOT_COMMANDS_TOO_MUCH); retrying with ${nextCommands.length}.`,
        );
        retryCommands = nextCommands;
      }
    }

    recordSuccess();
  } catch (error) {
    runtime.error?.(`Telegram command sync failed: ${String(error)}`);
  }
}
