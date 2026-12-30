import type { Context } from "grammy";
import {
  findCommandByNativeName,
  listNativeCommandSpecs,
  listNativeCommandSpecsForConfig,
} from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { mergeNativeCommandSpecs } from "openclaw/plugin-sdk/native-command-registry";
import { createPluginCommandRuntime } from "openclaw/plugin-sdk/plugin-command-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { danger } from "openclaw/plugin-sdk/runtime-env";
import { prepareSkillCommandsForAgents } from "openclaw/plugin-sdk/skill-commands-runtime";
import type {
  TelegramNativeCommandCallbackDispatcher,
  TelegramPluginCommandContinuation,
} from "./bot-handlers.types.js";
import type { TelegramBuiltinCommandResult } from "./bot-native-command-builtins.js";
import type { TelegramCommandExecutorParams } from "./bot-native-command-dispatch.js";
import {
  buildCappedTelegramMenuCommands,
  buildPluginTelegramMenuCommands,
  syncTelegramMenuCommands,
} from "./bot-native-command-menu.js";
import type { TelegramUpdateKeyContext } from "./bot-updates.js";
import {
  normalizeTelegramCommandName,
  resolveTelegramCustomCommands,
  TELEGRAM_COMMAND_NAME_PATTERN,
} from "./command-config.js";

const loadTelegramBuiltinCommandExecutor = createLazyRuntimeModule(
  () => import("./bot-native-command-builtins.js"),
);
const loadTelegramPluginCommandExecutor = createLazyRuntimeModule(
  () => import("./bot-native-command-plugins.js"),
);

const TELEGRAM_MENU_COMMANDS = ["new", "stop", "status", "model", "skill", "commands", "help"];

type TelegramNativeCommandContext = Context & { match?: string };

type RegisterTelegramNativeCommandsParams = Omit<
  TelegramCommandExecutorParams,
  "botUser" | "msg" | "rawText"
> & {
  cfg: OpenClawConfig;
  telegramCfg: TelegramAccountConfig;
  nativeEnabled: boolean;
  nativeSkillsEnabled: boolean;
  shouldSkipUpdate: (ctx: TelegramUpdateKeyContext) => boolean;
  continuePluginCommandTurn: TelegramPluginCommandContinuation;
};

export const registerTelegramNativeCommands = async ({
  cfg,
  telegramCfg,
  nativeEnabled,
  nativeSkillsEnabled,
  shouldSkipUpdate,
  continuePluginCommandTurn,
  ...executorParams
}: RegisterTelegramNativeCommandsParams): Promise<{
  nativeCommandNames: ReadonlyMap<string, string>;
  nativeCommandCallbackDispatcher?: TelegramNativeCommandCallbackDispatcher;
}> => {
  const { bot, runtime, accountId, opts } = executorParams;
  const boundRoute =
    nativeEnabled && nativeSkillsEnabled
      ? resolveAgentRoute({ cfg, channel: "telegram", accountId })
      : null;
  if (nativeEnabled && nativeSkillsEnabled && !boundRoute) {
    runtime.log?.(
      "nativeSkillsEnabled is true but no agent route is bound for this Telegram account; skill commands will not appear in the native menu.",
    );
  }
  const reservedSkillCommandNames = new Set<string>();
  const skillCommands =
    nativeEnabled && nativeSkillsEnabled && boundRoute
      ? await prepareSkillCommandsForAgents({
          cfg,
          agentIds: [boundRoute.agentId],
          collectReservedNames: reservedSkillCommandNames,
        })
      : [];
  const pluginCommandRuntime = createPluginCommandRuntime();
  const pluginCommandSpecs = pluginCommandRuntime.listNativeCandidates("telegram");
  const nativeCommandSpecs = nativeEnabled
    ? listNativeCommandSpecsForConfig(cfg, {
        skillCommands,
        provider: "telegram",
        includeBundledChannelFallback: false,
      })
    : [];
  const reservedCommands = new Set(
    listNativeCommandSpecs({ provider: "telegram", includeBundledChannelFallback: false }).map(
      (command) => normalizeTelegramCommandName(command.name),
    ),
  );
  const customResolution = resolveTelegramCustomCommands({
    commands: telegramCfg.customCommands,
    reservedCommands,
  });
  for (const issue of customResolution.issues) {
    runtime.error?.(danger(issue.message));
  }
  for (const name of reservedSkillCommandNames) {
    reservedCommands.add(normalizeTelegramCommandName(name));
  }
  const pluginCatalog = buildPluginTelegramMenuCommands({
    specs: pluginCommandSpecs,
    existingCommands: new Set(reservedCommands),
  });
  for (const issue of pluginCatalog.issues) {
    runtime.error?.(danger(issue));
  }
  const pluginCommands = pluginCatalog.selectedCommands.map((command) =>
    Object.assign({}, command, {
      name: command.command,
      acceptsArgs: command.spec.acceptsArgs,
    }),
  );
  const mergedCommands = new Set(
    mergeNativeCommandSpecs({
      primary: nativeCommandSpecs,
      secondary: pluginCommands,
      reservedSecondaryNames: reservedCommands,
    }),
  );
  const nativeCommands = nativeCommandSpecs.filter((command) => mergedCommands.has(command));
  const builtinCommands = listNativeCommandSpecsForConfig(cfg, {
    provider: "telegram",
    includeBundledChannelFallback: false,
  });
  for (const command of nativeCommands) {
    const normalized = normalizeTelegramCommandName(command.name);
    if (!TELEGRAM_COMMAND_NAME_PATTERN.test(normalized)) {
      runtime.error?.(
        danger(
          `Native command "${command.name}" is invalid for Telegram (resolved to "${normalized}"). Skipping.`,
        ),
      );
    }
  }
  const builtinMenuCommands = TELEGRAM_MENU_COMMANDS.flatMap((name) => {
    const command = nativeCommands.find((candidate) => candidate.name === name);
    return command ? [{ command: name, description: command.description }] : [];
  });
  const menuCatalog = buildCappedTelegramMenuCommands(
    customResolution.commands,
    builtinMenuCommands,
  );
  const loginCommand = builtinCommands.find(
    (command) =>
      findCommandByNativeName(command.name, "telegram", { includeBundledChannelFallback: false })
        ?.key === "login",
  );
  const nativeCommandNames = new Map<string, string>(
    nativeCommands.map((command) => [normalizeTelegramCommandName(command.name), command.name]),
  );
  const {
    commandsToRegister,
    totalCommands,
    maxCommands,
    overflowCount,
    maxTotalChars,
    descriptionTrimmed,
    textBudgetDropCount,
  } = menuCatalog;
  if (overflowCount > 0) {
    runtime.log?.(
      `Telegram limits bots to ${maxCommands} commands. ` +
        `${totalCommands} configured; registering first ${maxCommands}. ` +
        `Use channels.telegram.commands.native: false to disable, or reduce custom commands.`,
    );
  }
  if (descriptionTrimmed) {
    runtime.log?.(
      `Telegram menu text exceeded the conservative ${maxTotalChars}-character payload budget; shortening descriptions to keep ${commandsToRegister.length} commands visible.`,
    );
  }
  if (textBudgetDropCount > 0) {
    runtime.log?.(
      `Telegram menu text still exceeded the conservative ${maxTotalChars}-character payload budget after shortening descriptions; registering first ${commandsToRegister.length} commands.`,
    );
  }
  void syncTelegramMenuCommands({
    bot,
    runtime,
    commandsToRegister,
    accountId,
    botId: opts.botInfo?.id,
    botToken: opts.token,
  });

  const handleNativeCommand = async (
    commandName: string,
    botUser: Context["me"],
    msg: NonNullable<Context["message"]>,
    rawText: string,
    shouldSkip?: () => boolean,
  ): Promise<TelegramBuiltinCommandResult> => {
    const { executeTelegramBuiltinCommand } = await loadTelegramBuiltinCommandExecutor();
    return await executeTelegramBuiltinCommand({
      ...executorParams,
      botUser,
      msg,
      rawText,
      commandName,
      shouldSkip,
    });
  };
  for (const command of nativeCommands) {
    bot.command(normalizeTelegramCommandName(command.name), async (ctx, next) => {
      // A forwarded command is someone else's text; the message path keeps it as ordinary content.
      if (!ctx.message || ctx.message.forward_origin) {
        await next();
        return;
      }
      const result = await handleNativeCommand(
        command.name,
        ctx.me,
        ctx.message,
        typeof ctx.match === "string" ? ctx.match.trim() : "",
        () => shouldSkipUpdate(ctx),
      );
      if (result === "fall-through") {
        await next();
      }
    });
  }

  for (const pluginCommand of pluginCommands) {
    if (!mergedCommands.has(pluginCommand)) {
      continue;
    }
    bot.command(pluginCommand.command, async (ctx: TelegramNativeCommandContext, next) => {
      if (ctx.message?.forward_origin) {
        await next();
        return;
      }
      if (shouldSkipUpdate(ctx) || !ctx.message) {
        return;
      }
      const { executeTelegramPluginCommand } = await loadTelegramPluginCommandExecutor();
      const message = ctx.message;
      await executeTelegramPluginCommand({
        ...executorParams,
        botUser: ctx.me,
        msg: message,
        rawText: ctx.match?.trim() ?? "",
        commandName: pluginCommand.command,
        candidate: pluginCommand.spec,
        continueAgentTurn: (turn) =>
          continuePluginCommandTurn({
            ...turn,
            ctx: { message, update: ctx.update, me: ctx.me, getFile: ctx.getFile.bind(ctx) },
          }),
      });
    });
  }

  if (!loginCommand) {
    return { nativeCommandNames };
  }
  const nativeCommandCallbackDispatcher: TelegramNativeCommandCallbackDispatcher = async ({
    botUser,
    callbackQuery,
    commandText,
  }) => {
    const commandBody = commandText.slice(1).trim();
    const separatorIndex = commandBody.search(/\s/u);
    const commandName = (separatorIndex === -1 ? commandBody : commandBody.slice(0, separatorIndex))
      .split("@", 1)[0]
      ?.toLowerCase();
    const commandDefinition = commandName
      ? findCommandByNativeName(commandName, "telegram", { includeBundledChannelFallback: false })
      : undefined;
    if (commandDefinition?.key !== "login") {
      return { handled: false, clearButtons: false };
    }
    const callbackMessage = callbackQuery.message;
    if (!callbackMessage || callbackMessage.date <= 0 || callbackMessage.chat.type === "channel") {
      return { handled: true, clearButtons: false };
    }
    const rawText = separatorIndex === -1 ? "" : commandBody.slice(separatorIndex + 1).trim();
    const result = await handleNativeCommand(
      loginCommand.name,
      botUser,
      {
        ...callbackMessage,
        chat: callbackMessage.chat,
        from: callbackQuery.from,
        text: commandText,
      },
      rawText,
    );
    return { handled: true, clearButtons: result === "handled-clear-buttons" };
  };
  return { nativeCommandNames, nativeCommandCallbackDispatcher };
};
