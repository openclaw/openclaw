import {
  buildModelAliasIndex,
  resolveAgentConfig,
  resolveDefaultModelForAgent,
  resolveModelRefFromString,
  resolveThinkingDefaultWithRuntimeCatalog,
} from "openclaw/plugin-sdk/agent-runtime";
import {
  buildCommandTextFromArgs,
  canResolveCommandArgMenu,
  findCommandByNativeName,
  formatCommandArgMenuTitle,
  formatFastModeCurrentStatus,
  parseCommandArgs,
  resolveCommandArgMenuAsync,
  resolveEffectiveAgentRuntime,
  resolveFastModeState,
  resolveStoredModelOverrideAsync,
} from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveChannelModelOverride } from "openclaw/plugin-sdk/model-session-runtime";
import { loadCommandArgMenuModelCatalog } from "openclaw/plugin-sdk/native-command-registry";
import {
  getSessionEntryAsync,
  resolveStorePath,
  type SessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import {
  prepareTelegramCommandDispatch,
  type TelegramCommandExecutorParams,
} from "./bot-native-command-dispatch.js";
import { buildInlineKeyboard } from "./inline-keyboard.js";
import { buildTelegramNativeCommandCallbackData } from "./native-command-callback-data.js";

type TelegramCommandMenuModelContext = {
  provider?: string;
  model?: string;
  agentRuntime?: string;
  thinkingLevel?: string;
  fastMode?: SessionEntry["fastMode"];
  sessionEntry?: SessionEntry;
};

type TelegramMenuModelParams = {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  modelParentSessionKey?: null;
  chatId?: string;
};

/**
 * What the next reply in an unpinned DM topic runs on: the channel's model, else the agent
 * default. With no configured model there is no provider to qualify a bare channel model id.
 */
function resolveTelegramUnpinnedTopicModel(
  params: TelegramMenuModelParams,
  defaultModel: { provider: string; model: string } | undefined,
): { provider: string; model: string } | undefined {
  if (!defaultModel) {
    return undefined;
  }
  const channelModel = resolveChannelModelOverride({
    cfg: params.cfg,
    channel: "telegram",
    groupChatType: "direct",
    directUserIds: [params.chatId],
  });
  const selectionContext = {
    cfg: params.cfg,
    agentId: params.agentId,
    defaultProvider: defaultModel.provider,
  };
  const channelRef = channelModel
    ? resolveModelRefFromString({
        ...selectionContext,
        raw: channelModel.model,
        aliasIndex: buildModelAliasIndex(selectionContext),
      })?.ref
    : undefined;
  return channelRef ?? { provider: defaultModel.provider, model: defaultModel.model };
}

async function resolveTelegramCommandMenuModelContext(
  params: TelegramMenuModelParams,
  mode: "menu" | "fast" = "menu",
): Promise<TelegramCommandMenuModelContext> {
  // Fast menus retain configured defaults even if session lookup fails.
  const fastDefault = mode === "fast" ? resolveDefaultModelForAgent(params) : undefined;
  const fallback = fastDefault ? { provider: fastDefault.provider, model: fastDefault.model } : {};
  if (!params.sessionKey.trim()) {
    return fallback;
  }
  try {
    const storePath = resolveStorePath(params.cfg.session?.store, { agentId: params.agentId });
    const defaultModel = fastDefault ?? resolveDefaultModelForAgent(params);
    const entry = await getSessionEntryAsync({ storePath, sessionKey: params.sessionKey });
    const thinkingLevel = normalizeOptionalString(entry?.thinkingLevel);
    const fastMode = entry?.fastMode;
    let context: TelegramCommandMenuModelContext;
    if (entry?.modelOverrideSource === "auto" && normalizeOptionalString(entry.modelOverride)) {
      context = defaultModel ? { provider: defaultModel.provider, model: defaultModel.model } : {};
    } else {
      const override = await resolveStoredModelOverrideAsync({
        sessionEntry: entry,
        loadSessionEntry: (sessionKey) => getSessionEntryAsync({ storePath, sessionKey }),
        sessionKey: params.sessionKey,
        parentSessionKey: entry?.parentSessionKey ?? params.modelParentSessionKey,
        defaultProvider: defaultModel?.provider,
      });
      if (!override?.model && params.modelParentSessionKey === null) {
        // The row's last-run model may still be the DM pin this topic used to inherit.
        context = resolveTelegramUnpinnedTopicModel(params, defaultModel) ?? {};
      } else if (mode === "fast") {
        return {
          provider: override?.provider ?? defaultModel?.provider,
          model: override?.model ?? defaultModel?.model,
          sessionEntry: entry,
        };
      } else if (override?.model) {
        context = {
          provider: override.provider || defaultModel?.provider,
          model: override.model,
        };
      } else {
        const provider =
          normalizeOptionalString(entry?.providerOverride) ??
          normalizeOptionalString(entry?.modelProvider);
        const model =
          normalizeOptionalString(entry?.modelOverride) ?? normalizeOptionalString(entry?.model);
        context = {
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
        };
      }
    }
    if (mode === "fast") {
      return { ...context, sessionEntry: entry };
    }
    const runtimeProvider = context.provider ?? defaultModel?.provider;
    const runtimeModel = context.model ?? defaultModel?.model;
    return {
      ...context,
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(fastMode !== undefined ? { fastMode } : {}),
      // No selected or configured model: the runtime is unknown until one is chosen.
      ...(runtimeProvider && runtimeModel
        ? {
            agentRuntime: resolveEffectiveAgentRuntime({
              cfg: params.cfg,
              provider: runtimeProvider,
              modelId: runtimeModel,
              agentId: params.agentId,
              sessionKey: params.sessionKey,
              sessionEntry: entry,
            }),
          }
        : {}),
    };
  } catch {
    return fallback;
  }
}

export type TelegramBuiltinCommandResult = "handled" | "handled-clear-buttons" | "fall-through";

export async function executeTelegramBuiltinCommand(
  params: TelegramCommandExecutorParams & {
    commandName: string;
    shouldSkip?: () => boolean;
  },
): Promise<TelegramBuiltinCommandResult> {
  // Loaded-registry lookup only: Telegram defines no resolveNativeCommandName
  // hook, and the bundled fallback would jiti-load the plugin source in dev/test.
  const commandDefinition = findCommandByNativeName(params.commandName, "telegram", {
    includeBundledChannelFallback: false,
  });
  if (!commandDefinition) {
    return "fall-through";
  }
  const commandArgs = parseCommandArgs(commandDefinition, params.rawText);
  const prompt = buildCommandTextFromArgs(commandDefinition, commandArgs);
  if (
    commandDefinition.key !== "login" &&
    !canResolveCommandArgMenu({ command: commandDefinition, args: commandArgs })
  ) {
    return "fall-through";
  }
  if (commandDefinition.key === "login" && params.shouldSkip?.()) {
    return "handled";
  }
  const dispatch = await prepareTelegramCommandDispatch({ ...params, requireAuth: true });
  if (!dispatch) {
    return "handled";
  }
  if (commandDefinition.key === "login") {
    const { executeTelegramLoginCommand } = await import("./bot-native-command-login.js");
    const currentProvider =
      (
        await resolveTelegramCommandMenuModelContext({
          cfg: dispatch.runtimeCfg,
          agentId: dispatch.route.agentId,
          sessionKey: dispatch.targetSessionKey,
          modelParentSessionKey: dispatch.modelParentSessionKey,
          chatId: String(dispatch.msg.chat.id),
        })
      ).provider ??
      resolveDefaultModelForAgent({
        cfg: dispatch.runtimeCfg,
        agentId: dispatch.route.agentId,
      })?.provider;
    const clearButtons = await executeTelegramLoginCommand({
      dispatch,
      commandText: prompt,
      currentProvider,
    });
    return clearButtons ? "handled-clear-buttons" : "handled";
  }

  const menuNeedsModelContext =
    commandDefinition.argsMenu &&
    !(commandArgs?.raw && !commandArgs.values) &&
    commandDefinition.args?.some(
      (arg) => typeof arg.choices === "function" && commandArgs?.values?.[arg.name] == null,
    );
  const menuContextParams = {
    cfg: dispatch.runtimeCfg,
    agentId: dispatch.route.agentId,
    sessionKey: menuNeedsModelContext ? dispatch.targetSessionKey : "",
    modelParentSessionKey: dispatch.modelParentSessionKey,
    chatId: String(dispatch.msg.chat.id),
  };
  const menuModelContext = menuNeedsModelContext
    ? await resolveTelegramCommandMenuModelContext(
        menuContextParams,
        commandDefinition.key === "fast" ? "fast" : "menu",
      )
    : {};
  // Native /think must not wait on provider discovery; persisted rows retain its metadata.
  const menuModelCatalog =
    commandDefinition.key === "think" && menuNeedsModelContext
      ? await loadCommandArgMenuModelCatalog({
          cfg: dispatch.runtimeCfg,
          agentId: dispatch.route.agentId,
        })
      : undefined;
  const menu = await resolveCommandArgMenuAsync({
    command: commandDefinition,
    args: commandArgs,
    cfg: dispatch.runtimeCfg,
    session: { agentId: dispatch.route.agentId, sessionKey: dispatch.targetSessionKey },
    ...menuModelContext,
    catalog: menuModelCatalog,
  });
  if (menu) {
    // The tracker consumes the update; a menu with no choices must leave it for the pipeline.
    if (params.shouldSkip?.()) {
      return "handled";
    }
    let currentThinkingLevel: string | undefined;
    if (commandDefinition.key === "think") {
      const catalog = menuModelCatalog ?? [];
      currentThinkingLevel = normalizeOptionalString(menuModelContext.thinkingLevel);
      if (!currentThinkingLevel) {
        currentThinkingLevel = normalizeOptionalString(
          resolveAgentConfig(dispatch.runtimeCfg, dispatch.route.agentId)?.thinkingDefault,
        );
      }
      if (!currentThinkingLevel) {
        const defaultModel = resolveDefaultModelForAgent({
          cfg: dispatch.runtimeCfg,
          agentId: dispatch.route.agentId,
        });
        const provider = menuModelContext.provider ?? defaultModel?.provider;
        const model = menuModelContext.model ?? defaultModel?.model;
        currentThinkingLevel =
          provider && model
            ? await resolveThinkingDefaultWithRuntimeCatalog({
                cfg: dispatch.runtimeCfg,
                agentId: dispatch.route.agentId,
                provider,
                model,
                agentRuntime: menuModelContext.agentRuntime,
                loadModelCatalog: async () => catalog,
              })
            : undefined;
      }
    }
    let currentFastModeStatus: string | undefined;
    if (commandDefinition.key === "fast") {
      const defaultModel = resolveDefaultModelForAgent({
        cfg: dispatch.runtimeCfg,
        agentId: dispatch.route.agentId,
      });
      const provider = menuModelContext.provider ?? defaultModel?.provider;
      const model = menuModelContext.model ?? defaultModel?.model;
      currentFastModeStatus =
        provider && model
          ? formatFastModeCurrentStatus(
              resolveFastModeState({
                cfg: dispatch.runtimeCfg,
                provider,
                model,
                agentId: dispatch.route.agentId,
                sessionEntry: menuModelContext.sessionEntry,
              }),
            )
          : undefined;
    }
    let title = formatCommandArgMenuTitle({ command: commandDefinition, menu });
    if (commandDefinition.key === "think" && currentThinkingLevel) {
      title = `Current thinking level: ${currentThinkingLevel}.\n${title}`;
    } else if (commandDefinition.key === "fast" && currentFastModeStatus) {
      const options = menu.choices
        .map((choice) => choice.label.trim())
        .filter(Boolean)
        .join(", ");
      title = options ? `${currentFastModeStatus}\nOptions: ${options}.` : currentFastModeStatus;
    }
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    for (let index = 0; index < menu.choices.length; index += 2) {
      rows.push(
        menu.choices.slice(index, index + 2).map((choice) => ({
          text: choice.label,
          callback_data: buildTelegramNativeCommandCallbackData(
            buildCommandTextFromArgs(commandDefinition, {
              values: { [menu.arg.name]: choice.value },
            }),
          ),
        })),
      );
    }
    const replyMarkup = buildInlineKeyboard(rows);
    await withTelegramApiErrorLogging({
      operation: "sendMessage",
      runtime: dispatch.runtime,
      fn: () =>
        dispatch.bot.api.sendMessage(dispatch.chatId, title, {
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          ...dispatch.threadParams,
        }),
    });
    await dispatch.recordDeliveredReply(
      prompt,
      `${title}\n${menu.choices.map((choice) => choice.label).join(", ")}`,
      "menu",
    );
    return "handled";
  }
  return "fall-through";
}
