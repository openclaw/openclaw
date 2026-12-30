import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveAgentEntry } from "../../agents/agent-scope-config.js";
import { resolveModelContextTokenProjection } from "../../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import { resolveFastModeState } from "../../agents/fast-mode.js";
import type { ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import type { ModelAliasIndex } from "../../agents/model-selection.js";
import { resolveSandboxRuntimeStatusAsync } from "../../agents/sandbox/runtime-status.js";
import { resolveSessionSpeedModelRef } from "../../agents/session-model-ref.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isFastTestRuntimeEnv } from "../../infra/env.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import {
  expandExplicitSkillReferences,
  hasSkillReferenceCandidate,
} from "../../skills/discovery/chat-command-invocation.js";
import { resolveCommandAuthorizationAsync } from "../command-auth.js";
import {
  projectChannelCommandText,
  readChannelCommandSource,
  sliceChannelCommandSource,
} from "../command-source.js";
import { isAuthorizedTextSlashCommandTurn } from "../command-turn-context.js";
import { normalizeCommandBody, resolveCommandTargetRange } from "../commands-registry-normalize.js";
import { listReservedChatSlashCommandNames } from "../commands-registry.data.js";
import { shouldHandleTextCommands } from "../commands-text-routing.js";
import { hasNumericProfileSuffix, INVALID_QUOTED_MODEL } from "../model.js";
import { markCommandReplyForDelivery } from "../reply-payload.js";
import type {
  FinalizedRuntimeMsgContext,
  FinalizedTemplateContext as TemplateContext,
} from "../templating.js";
import {
  normalizeThinkLevel,
  type ElevatedLevel,
  type ReasoningLevel,
  type ThinkLevel,
  type VerboseLevel,
} from "../thinking.js";
import { resolveBlockStreamingChunking } from "./block-streaming.js";
import { buildCommandContext } from "./commands-context.js";
import { matchSlashCommandToken } from "./commands-slash-parse.js";
import { isDirectiveOnly } from "./directive-handling.directive-only.js";
import {
  parseInlineSessionDirectives,
  resolveReplyDirectiveCommand,
} from "./directive-handling.parse.js";
import { createCommandSourceCleanup, type DirectiveRemoval } from "./directive-parsing.js";
import { applyInlineDirectiveOverrides } from "./get-reply-directives-apply.js";
import {
  clearExecInlineDirectives,
  clearInlineDirectives,
  resolveModelSelectionErrorReply,
} from "./get-reply-directives-utils.js";
import { resolveReplyExecOverrides } from "./get-reply-exec-overrides.js";
import { shouldUseReplyFastTestRuntime } from "./get-reply-fast-path.js";
import { listCommandModelAliases } from "./get-reply-model-aliases.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { defaultGroupActivation, resolveGroupRequireMention } from "./groups.js";
import { HISTORY_CONTEXT_MARKER, RECENT_HISTORY_CONTEXT_MARKER } from "./history.js";
import { stripMentions } from "./mentions.js";
import { prepareInlineModelDirectiveMatcher } from "./model-selection-directive.js";
import { createModelSelectionState } from "./model-selection.js";
import type { PreparedReplyConversation } from "./prompt-session-context.js";
import { formatElevatedUnavailableMessage, resolveElevatedPermissions } from "./reply-elevated.js";
import { extractInlineSimpleCommand, stripInlineStatus } from "./reply-inline.js";
import { createReplyModelLevelResolver } from "./reply-model-levels.js";
import {
  recordReplyPreRunRejection,
  resolveReplyOperationRunState,
} from "./reply-operation-run-state.js";
import type { TypingController } from "./typing.js";

type AgentDefaults = NonNullable<OpenClawConfig["agents"]>["defaults"];

const commandsRegistryLoader = createLazyImportLoader(
  () => import("../commands-registry.runtime.js"),
);
const skillCommandsLoader = createLazyImportLoader(
  () => import("../../skills/discovery/chat-commands.runtime.js"),
);

export async function resolveReplyDirectives(params: {
  ctx: FinalizedRuntimeMsgContext;
  cfg: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  agentCfg: AgentDefaults;
  sessionCtx: TemplateContext;
  sessionEntry: SessionEntry;
  sessionStore: Record<string, SessionEntry>;
  sessionKey: string;
  runtimePolicySessionKey: string;
  storePath?: string;
  sessionScope: Parameters<typeof applyInlineDirectiveOverrides>[0]["sessionScope"];
  conversation: PreparedReplyConversation;
  isGroup: boolean;
  triggerBodyNormalized: string;
  resetTriggered: boolean;
  commandAuthorized: boolean;
  defaultProvider: string;
  defaultModel: string | undefined;
  primaryProvider?: string;
  primaryModel?: string | undefined;
  aliasIndex: ModelAliasIndex;
  provider: string;
  model: string | undefined;
  hasResolvedTurnModelOverride?: boolean;
  typing: TypingController;
  opts?: InternalGetReplyOptions;
  skillFilter?: string[];
  preparedModelCatalog?: ModelCatalogSnapshot;
}) {
  const {
    ctx,
    cfg,
    agentId,
    agentCfg,
    workspaceDir,
    sessionCtx,
    sessionEntry,
    sessionStore,
    sessionKey,
    runtimePolicySessionKey,
    storePath,
    conversation,
    isGroup,
    triggerBodyNormalized,
    resetTriggered,
    commandAuthorized,
    defaultProvider,
    defaultModel,
    primaryProvider,
    primaryModel,
    hasResolvedTurnModelOverride,
    typing,
    opts,
    skillFilter,
  } = params;
  let { provider, model } = params;
  const agentEntry = resolveAgentEntry(cfg, agentId);
  const targetSessionEntry = sessionStore[sessionKey] ?? sessionEntry;

  const commandText = sessionCtx.commandText;
  const startsWithSlash = (isGroup ? stripMentions(commandText, ctx, cfg, agentId) : commandText)
    .trimStart()
    .startsWith("/");
  const commandContext = {
    ctx,
    cfg,
    agentId,
    sessionKey,
    isGroup,
    triggerBodyNormalized,
    commandAuthorized,
  };
  const command = buildCommandContext(
    commandContext,
    await resolveCommandAuthorizationAsync(commandContext),
  );
  const allowTextCommands = shouldHandleTextCommands({
    cfg,
    surface: command.surface,
    commandSource: ctx.CommandSource,
  });
  const canInterpretTextDirectives =
    allowTextCommands &&
    command.isAuthorizedSender &&
    ctx.CommandInterpretationSuppressed !== true &&
    matchSlashCommandToken(command.commandBodyNormalized, "/followup") === null;
  const aliases = listCommandModelAliases(cfg, agentId, commandText);
  const reservedCommands = aliases.length ? listReservedChatSlashCommandNames() : new Set<string>();
  const isAvailableAlias = (alias: string) =>
    !reservedCommands.has(normalizeLowercaseStringOrEmpty(alias));
  const hasSkillReferences =
    canInterpretTextDirectives && hasSkillReferenceCandidate(command.commandBodyNormalized);
  const skillCommandContext = {
    workspaceDir,
    cfg,
    agentId,
    sessionEntry: targetSessionEntry,
    sessionKey,
  };

  const skillCommands =
    canInterpretTextDirectives &&
    (hasSkillReferences || (/(?:^|\s)\//u.test(commandText) && aliases.some(isAvailableAlias)))
      ? await (
          await skillCommandsLoader.load()
        ).prepareSkillCommandsForWorkspace({
          ...skillCommandContext,
          skillFilter,
        })
      : [];
  for (const skill of skillCommands) {
    reservedCommands.add(normalizeLowercaseStringOrEmpty(skill.name));
  }

  const allSkillCommands =
    hasSkillReferences && skillFilter !== undefined
      ? await (
          await skillCommandsLoader.load()
        ).prepareSkillCommandsForWorkspace({
          ...skillCommandContext,
          includeAllowlistHidden: true,
        })
      : skillCommands;
  const explicitSkillReferences = hasSkillReferences
    ? expandExplicitSkillReferences({
        text: command.commandBodyNormalized,
        skillCommands,
        allSkillCommands,
      })
    : undefined;
  if (explicitSkillReferences?.error) {
    typing.cleanup();
    return {
      kind: "reply" as const,
      reply: markCommandReplyForDelivery({ text: explicitSkillReferences.error }),
    };
  }
  const hasExplicitSkillInvocation = Boolean(explicitSkillReferences?.skills.length);
  const canInterpretMessageDirectives =
    startsWithSlash && canInterpretTextDirectives && !hasExplicitSkillInvocation;

  const configuredAliases = aliases.filter(isAvailableAlias);
  const commandTurn = ctx.CommandTurn;
  let commandKey: string | undefined;
  if (commandTurn.kind === "native" && command.isAuthorizedSender && commandTurn.commandName) {
    commandKey = (await commandsRegistryLoader.load()).findCommandByNativeName(
      commandTurn.commandName,
      command.channel,
      { includeBundledChannelFallback: false },
    )?.key;
  } else if (canInterpretTextDirectives && isAuthorizedTextSlashCommandTurn(commandTurn)) {
    commandKey = (await commandsRegistryLoader.load()).resolveTextCommand(
      command.commandBodyNormalized,
      cfg,
    )?.command.key;
  }
  const explicitDirectiveCommand = resolveReplyDirectiveCommand(commandKey);
  const normalizeDirectiveBody = (text: string) =>
    normalizeCommandBody(text, { botUsername: ctx.BotUsername, preserveArguments: true });
  const channelCommandSource = readChannelCommandSource(sessionCtx);
  const projectedChannelText = channelCommandSource
    ? normalizeDirectiveBody(projectChannelCommandText(channelCommandSource))
    : undefined;
  const directiveInput =
    commandTurn.kind === "native" && !explicitDirectiveCommand && projectedChannelText !== undefined
      ? projectedChannelText
      : commandText;
  const directiveCommandText =
    explicitDirectiveCommand && commandTurn.kind === "text-slash"
      ? normalizeDirectiveBody(directiveInput)
      : directiveInput;
  const agentText =
    sessionCtx.agentText === commandText ? directiveCommandText : sessionCtx.agentText;
  const routingCommand: NonNullable<Parameters<typeof parseInlineSessionDirectives>[1]>["command"] =
    explicitDirectiveCommand
      ? { kind: commandTurn.kind === "native" ? "native" : "text", name: explicitDirectiveCommand }
      : undefined;
  let preparedModelCatalog = params.preparedModelCatalog;
  function* modelIds(requestedProvider = defaultProvider) {
    for (const keys of [
      Object.keys(agentEntry?.models ?? {}),
      agentEntry?.modelPolicy?.allow,
      cfg.agents?.defaults?.modelPolicy?.allow,
      Object.keys(cfg.agents?.defaults?.models ?? {}),
    ]) {
      for (const key of keys ?? []) {
        if (key.startsWith(requestedProvider + "/")) {
          yield key.slice(requestedProvider.length + 1);
        }
      }
    }
    for (const entry of cfg.models?.providers?.[requestedProvider]?.models ?? []) {
      yield entry.id;
    }
    for (const entry of preparedModelCatalog?.entries ?? []) {
      if (entry.provider === requestedProvider) {
        yield entry.id;
      }
    }
  }
  let isKnownInlineModel: ((raw: string) => boolean) | undefined;
  const parseDirectives = (text: string, onRemove?: DirectiveRemoval) =>
    startsWithSlash
      ? parseInlineSessionDirectives(text, {
          modelAliases: configuredAliases,
          modelAliasIndex: params.aliasIndex,
          modelIds,
          isKnownInlineModel,
          allowStatusDirective: canInterpretMessageDirectives,
          command: routingCommand,
          onRemove,
        })
      : clearInlineDirectives(text);
  const cleanStatus = (text: string, onRemove?: DirectiveRemoval) =>
    canInterpretMessageDirectives ? stripInlineStatus(text, onRemove).cleaned : text;
  let directives = parseDirectives(directiveCommandText);
  if (
    (directives.invalidModelProfile || directives.invalidQuotedModel) &&
    (canInterpretMessageDirectives || routingCommand?.kind === "native")
  ) {
    typing.cleanup();
    recordReplyPreRunRejection(resolveReplyOperationRunState(opts), "session-directive-rejected");
    return {
      kind: "reply" as const,
      reply: markCommandReplyForDelivery({
        isError: true,
        text: directives.invalidQuotedModel
          ? INVALID_QUOTED_MODEL
          : "Invalid quoted profile for /model. Fix the account quoting and retry, or omit the account suffix.",
      }),
    };
  }
  const rawModel = directives.rawModelDirective?.trim();
  const hasInlineName =
    rawModel &&
    !rawModel.includes("/") &&
    !["default", "list", "status"].includes(rawModel.toLowerCase());
  const hasModelMention =
    (directives.rawModelProfile || rawModel?.includes("@")) &&
    /(?<!\S)\/model(?=$|\s|:)/i.test(directives.cleaned);
  if (
    canInterpretMessageDirectives &&
    directives.hasModelDirective &&
    directives.modelDirectiveSource === "model" &&
    (hasInlineName || hasModelMention) &&
    !isDirectiveOnly({ directives, cleanedBody: directives.cleaned, ctx, cfg, agentId, isGroup })
  ) {
    ({ preparedModelCatalog, isKnownInlineModel } = await prepareInlineModelDirectiveMatcher({
      cfg,
      agentId,
      defaultProvider,
      defaultModel,
      aliasIndex: params.aliasIndex,
      preparedModelCatalog,
    }));
    directives = parseDirectives(directiveCommandText);
  }
  if (canInterpretMessageDirectives && !directives.command && directives.unexpectedModelOption) {
    directives.command = { name: "model", unconsumedArguments: directives.unexpectedModelOption };
  }
  const inlineStatusRequested =
    directives.hasStatusDirective && directives.cleaned.trim().length > 0;
  if (inlineStatusRequested) {
    directives = { ...directives, hasStatusDirective: false };
  }
  if (isGroup && ctx.WasMentioned !== true) {
    if (directives.hasElevatedDirective && directives.elevatedLevel !== "off") {
      directives = {
        ...directives,
        hasElevatedDirective: false,
        elevatedLevel: undefined,
        rawElevatedLevel: undefined,
      };
    }
    if (directives.hasExecDirective && directives.execSecurity !== "deny") {
      directives = clearExecInlineDirectives(directives);
    }
  }

  if (
    canInterpretMessageDirectives &&
    !isDirectiveOnly({ directives, cleanedBody: directives.cleaned, ctx, cfg, agentId, isGroup })
  ) {
    const modelInfo =
      directives.modelDirectiveSource !== "alias" &&
      (directives.rawModelDirective
        ? ["list", "status"].includes(normalizeLowercaseStringOrEmpty(directives.rawModelDirective))
        : directives.rawModelProfile === undefined);
    const hasExecPolicy =
      directives.rawExecSecurity !== undefined || directives.rawExecAsk !== undefined;
    directives = {
      ...directives,
      ...(modelInfo
        ? {
            hasModelDirective: false,
            rawModelDirective: undefined,
            rawModelProfile: undefined,
            rawModelRuntime: undefined,
            modelDirectiveSource: undefined,
            modelScope: undefined,
            modelScopeConflict: false,
          }
        : {}),
      hasExecDirective: hasExecPolicy,
      hasExecOptions: hasExecPolicy,
      execHost: undefined,
      execNode: undefined,
      rawExecHost: undefined,
      rawExecNode: undefined,
      invalidExecHost: false,
      invalidExecNode: false,
    };
  }

  const unauthorizedReasoningDirectiveAttempt =
    !command.isAuthorizedSender && directives.hasReasoningDirective;
  const canInterpretDirectives = canInterpretMessageDirectives || directives.command !== undefined;
  let cleanedBody = agentText;
  let inlineCommand: string | undefined;
  if (!canInterpretDirectives) {
    directives = clearInlineDirectives(directiveCommandText);
  } else {
    const cleanedCommand = cleanStatus(directives.cleaned);
    const requestedInlineCommand =
      canInterpretMessageDirectives && !routingCommand && ctx.CommandSource !== "native"
        ? extractInlineSimpleCommand(cleanedCommand)
        : null;
    if (
      directiveCommandText !== "" &&
      (cleanedCommand !== directiveCommandText || requestedInlineCommand)
    ) {
      const nativeBuiltin = routingCommand?.kind === "native";
      const commandBody = directiveCommandText.trim();
      const promptStart = agentText.trimStart();
      const canProject =
        !promptStart.startsWith(HISTORY_CONTEXT_MARKER) &&
        !promptStart.startsWith(RECENT_HISTORY_CONTEXT_MARKER);
      const leadsPrompt = (text: string) =>
        text !== "" && (agentText === text || agentText.startsWith(`${text}\n`));
      const cleanSender = (text: string, remove?: DirectiveRemoval) => {
        const cleaned = cleanStatus(parseDirectives(text, remove).cleaned, remove);
        if (!requestedInlineCommand) {
          return cleaned;
        }
        const shortcut = extractInlineSimpleCommand(cleaned);
        if (shortcut?.command !== requestedInlineCommand.command) {
          return cleaned;
        }
        inlineCommand = shortcut.command;
        if (remove) {
          extractInlineSimpleCommand(cleaned, remove);
        }
        return shortcut.cleaned;
      };
      const mappedSource =
        channelCommandSource &&
        (projectedChannelText?.trim() === commandBody ||
          (nativeBuiltin &&
            normalizeDirectiveBody(channelCommandSource.text).trim() === commandBody))
          ? resetTriggered && channelCommandSource.text.endsWith(agentText)
            ? sliceChannelCommandSource(
                channelCommandSource,
                channelCommandSource.text.length - agentText.length,
              )
            : channelCommandSource
          : undefined;
      if (mappedSource && canProject && leadsPrompt(mappedSource.text)) {
        const cleanup = createCommandSourceCleanup(mappedSource, {
          targetRange: resolveCommandTargetRange(
            nativeBuiltin ? mappedSource.text : projectChannelCommandText(mappedSource),
            { botUsername: ctx.BotUsername },
          ),
          includeLabels: nativeBuiltin,
        });
        cleanSender(cleanup.text, cleanup.remove);
        cleanedBody = cleanup.finish() + agentText.slice(mappedSource.text.length);
      } else if (!channelCommandSource || nativeBuiltin) {
        const preparedSource = ctx.ChannelContext?.chat?.commandSourceText;
        const fallbackRawText =
          resetTriggered || agentText === directiveCommandText ? agentText : ctx.rawText;
        const normalizeSource = (text: string, stripProviderMentions = isGroup) =>
          normalizeCommandBody(
            stripProviderMentions ? stripMentions(text, ctx, cfg, agentId) : text,
            { botUsername: ctx.BotUsername },
          );
        const preparedSourceMatches =
          typeof preparedSource === "string" &&
          normalizeSource(preparedSource, true) === commandBody;
        const rawText = preparedSourceMatches ? preparedSource : fallbackRawText;
        const contentStart = rawText.length - rawText.trimStart().length;
        const lineEnd = rawText.indexOf("\n", contentStart);
        const firstLine = lineEnd < 0 ? rawText : rawText.slice(0, lineEnd);
        const commandSource =
          preparedSourceMatches || resetTriggered || rawText.trim() === commandBody
            ? rawText
            : normalizeSource(firstLine) === commandBody
              ? firstLine
              : lineEnd >= 0 && normalizeSource(rawText) === commandBody
                ? rawText
                : undefined;
        if (commandSource !== undefined) {
          const leadingSender = leadsPrompt(rawText);
          const source =
            commandSource +
            (rawText[commandSource.length] === "\n" ||
            (leadingSender && agentText[commandSource.length] === "\n")
              ? "\n"
              : "");
          const cleanedSender = cleanSender(source);
          if (leadingSender && canProject) {
            cleanedBody = cleanedSender + agentText.slice(source.length);
          }
        }
        if (!agentText && !resetTriggered) {
          cleanedBody =
            inlineCommand && requestedInlineCommand
              ? requestedInlineCommand.cleaned
              : cleanedCommand;
        }
      }
    }
  }

  sessionCtx.agentText = cleanedBody;
  sessionCtx.BodyForAgent = cleanedBody;
  sessionCtx.Body = cleanedBody;
  sessionCtx.BodyStripped = cleanedBody;

  const messageProviderKey =
    normalizeOptionalLowercaseString(sessionCtx.Provider) ??
    normalizeLowercaseStringOrEmpty(ctx.Provider);
  const elevated = resolveElevatedPermissions({
    cfg,
    agentId,
    ctx,
    provider: messageProviderKey,
  });
  const elevatedEnabled = elevated.enabled;
  const elevatedAllowed = elevated.allowed;
  const elevatedFailures = elevated.failures;
  if (directives.hasElevatedDirective && (!elevatedEnabled || !elevatedAllowed)) {
    typing.cleanup();
    recordReplyPreRunRejection(resolveReplyOperationRunState(opts), "session-directive-rejected");
    const runtimeSandboxed = (
      await resolveSandboxRuntimeStatusAsync({
        cfg,
        agentId,
        sessionKey,
        classificationSessionKey: runtimePolicySessionKey,
        ...(runtimePolicySessionKey === sessionKey
          ? { preparedSessionEntry: targetSessionEntry }
          : {}),
      })
    ).sandboxed;
    return {
      kind: "reply" as const,
      reply: {
        text: formatElevatedUnavailableMessage({
          runtimeSandboxed,
          failures: elevatedFailures,
          sessionKey: ctx.SessionKey,
        }),
      },
    };
  }

  const requireMention = await resolveGroupRequireMention({
    cfg,
    group: conversation.group,
  });
  const defaultActivation = defaultGroupActivation(requireMention);
  const sessionThinkLevel = directives.clearThinkLevel
    ? undefined
    : (targetSessionEntry.thinkingLevel as ThinkLevel | undefined);
  const thinkingLevelOverride = normalizeThinkLevel(opts?.thinkingLevelOverride);
  const configuredThinkingDefault =
    normalizeThinkLevel(agentEntry?.thinkingDefault) ??
    normalizeThinkLevel(agentCfg?.thinkingDefault);
  const resolvedThinkLevel = thinkingLevelOverride ?? directives.thinkLevel ?? sessionThinkLevel;

  const resolvedVerboseLevel =
    directives.verboseLevel ??
    (targetSessionEntry.verboseLevel as VerboseLevel | undefined) ??
    agentEntry?.verboseDefault ??
    agentCfg?.verboseDefault;
  const configuredReasoningDefault = agentEntry?.reasoningDefault ?? agentCfg?.reasoningDefault;
  const canUseReasoningState =
    command.isAuthorizedSender ||
    command.senderIsOwner ||
    (Array.isArray(ctx.GatewayClientScopes) && ctx.GatewayClientScopes.includes("operator.admin"));
  const sessionReasoningLevel = targetSessionEntry.reasoningLevel as ReasoningLevel | undefined;
  const resolvedReasoningLevel: ReasoningLevel =
    directives.reasoningLevel ??
    (canUseReasoningState ? (sessionReasoningLevel ?? configuredReasoningDefault ?? "off") : "off");
  const resolvedElevatedLevel = elevatedAllowed
    ? (directives.elevatedLevel ??
      (targetSessionEntry.elevatedLevel as ElevatedLevel | undefined) ??
      agentCfg?.elevatedDefault ??
      "on")
    : "off";
  const blockStreamingEnabled =
    opts?.disableBlockStreaming === false ||
    (opts?.disableBlockStreaming !== true && agentCfg?.blockStreamingDefault === "on");
  const resolvedBlockStreamingBreak: "text_end" | "message_end" =
    !blockStreamingEnabled || agentCfg?.blockStreamingBreak === "message_end"
      ? "message_end"
      : "text_end";
  const blockReplyChunking = blockStreamingEnabled
    ? resolveBlockStreamingChunking(cfg, sessionCtx.Provider, sessionCtx.AccountId)
    : undefined;
  const useFastReplyRuntime = shouldUseReplyFastTestRuntime({
    cfg,
    isFastTestEnv: isFastTestRuntimeEnv(),
  });

  let modelState: Awaited<ReturnType<typeof createModelSelectionState>>;
  try {
    modelState = await createModelSelectionState({
      cfg,
      agentId,
      agentCfg,
      sessionEntry: targetSessionEntry,
      sessionStore,
      sessionKey,
      parentSessionKey:
        targetSessionEntry.parentSessionKey ?? ctx.ModelParentSessionKey ?? ctx.ParentSessionKey,
      storePath,
      defaultProvider,
      defaultModel,
      primaryProvider,
      primaryModel,
      provider,
      model,
      hasModelDirective:
        directives.hasModelDirective &&
        (!directives.rawModelProfile || Boolean(directives.rawModelDirective)),
      selectingProfile:
        directives.hasModelDirective &&
        (directives.rawModelProfile !== undefined ||
          hasNumericProfileSuffix(directives.rawModelDirective)),
      hasResolvedTurnModelOverride,
      preparedModelCatalog,
      operatorAuthority: opts?.operatorAuthority,
    });
  } catch (error) {
    const { reply, preRunRejection } = resolveModelSelectionErrorReply(error);
    typing.cleanup();
    recordReplyPreRunRejection(resolveReplyOperationRunState(opts), preRunRejection);
    return { kind: "reply" as const, reply };
  }
  ({ provider, model } = modelState);

  const contextTokenProjection = useFastReplyRuntime
    ? undefined
    : resolveModelContextTokenProjection({
        cfg,
        allowAsyncLoad: false,
        provider,
        model,
        modelContextWindow: modelState.modelContextWindow,
        modelContextTokens: modelState.modelContextTokens,
      });
  let contextTokens = contextTokenProjection?.contextTokens ?? DEFAULT_CONTEXT_TOKENS;

  const initialModelLabel = `${provider}/${model}`;
  const formatModelSwitchEvent = (label: string, alias?: string) =>
    alias ? `Model switched to ${alias} (${label}).` : `Model switched to ${label}.`;
  const isModelInfoDirective =
    directives.hasModelDirective &&
    directives.modelDirectiveSource !== "alias" &&
    ["status", "list"].includes(normalizeLowercaseStringOrEmpty(directives.rawModelDirective));
  const effectiveModelDirective = isModelInfoDirective ? undefined : directives.rawModelDirective;

  const applyResult = await applyInlineDirectiveOverrides({
    ...params,
    abortSignal: opts?.abortSignal,
    agentEntry,
    sessionEntry: targetSessionEntry,
    allowTextCommands,
    command,
    directives,
    elevatedEnabled,
    elevatedAllowed,
    elevatedFailures,
    provider,
    model,
    modelState,
    initialModelLabel,
    formatModelSwitchEvent,
    resolvedElevatedLevel,
    defaultActivation: () => defaultActivation,
    contextTokens,
    contextTokenProjection,
    effectiveModelDirective,
  });
  if (applyResult.kind === "reply") {
    recordReplyPreRunRejection(resolveReplyOperationRunState(opts), applyResult.preRunRejection);
    return { kind: "reply" as const, reply: markCommandReplyForDelivery(applyResult.reply) };
  }
  ({ directives, provider, model, contextTokens } = applyResult);
  const thinkingRuntime = model
    ? resolveEffectiveAgentRuntime({
        cfg,
        provider,
        modelId: model,
        agentId,
        sessionKey: runtimePolicySessionKey,
        sessionEntry: targetSessionEntry,
      })
    : undefined;
  const thinkingExplicitlySet =
    resolvedThinkLevel !== undefined ||
    configuredThinkingDefault !== undefined ||
    modelState.hasConfiguredThinkingDefault === true;

  const reasoningExplicitlySet =
    directives.reasoningLevel !== undefined ||
    unauthorizedReasoningDirectiveAttempt ||
    sessionReasoningLevel != null ||
    configuredReasoningDefault != null;
  const { directiveAck, perMessageQueueMode, perMessageQueueOptions } = applyResult;
  const resolvedFastModeState = resolveFastModeState({
    cfg,
    provider,
    model,
    agentId,
    sessionEntry: directives.clearFastMode ? undefined : targetSessionEntry,
    sessionModel: resolveSessionSpeedModelRef(cfg, targetSessionEntry, agentId),
  });
  const fastModeOverride = opts?.fastModeOverride ?? directives.fastMode;
  const resolvedFastModeAutoOnSeconds =
    opts?.fastModeAutoOnSecondsOverride ?? resolvedFastModeState.fastAutoOnSeconds;
  const resolvedFastModeAutoOnSecondsOverride = opts?.fastModeAutoOnSecondsOverride !== undefined;
  const execOverrides = resolveReplyExecOverrides({
    directives,
    sessionEntry: targetSessionEntry,
    agentExecDefaults: agentEntry?.tools?.exec,
  });

  return {
    kind: "continue" as const,
    result: {
      commandSource: commandText,
      command,
      allowTextCommands,
      skillCommands,
      directives,
      cleanedBody,
      inlineCommand,
      messageProviderKey,
      elevatedEnabled,
      elevatedAllowed,
      elevatedFailures,
      defaultActivation,
      resolveModelLevels: createReplyModelLevelResolver({
        modelState,
        abortSignal: opts?.abortSignal,
        selection: {
          provider,
          model,
          agentRuntime: thinkingRuntime,
          thinkLevel: resolvedThinkLevel,
          thinkingExplicit: thinkingExplicitlySet,
          reasoningLevel: resolvedReasoningLevel,
          reasoningExplicit: reasoningExplicitlySet,
        },
      }),
      resolvedFastMode: fastModeOverride ?? resolvedFastModeState.mode,
      resolvedFastModeAutoOnSeconds,
      resolvedFastModeOverride: fastModeOverride !== undefined,
      resolvedFastModeAutoOnSecondsOverride,
      resolvedVerboseLevel,
      resolvedElevatedLevel,
      execOverrides,
      blockStreamingEnabled,
      blockReplyChunking,
      resolvedBlockStreamingBreak,
      provider,
      model,
      requestedRouteResolution: effectiveModelDirective
        ? ("resolved" as const)
        : modelState.requestedRouteResolution,
      modelState,
      contextTokens,
      contextTokenProjection: applyResult.contextTokenProjection,
      inlineStatusRequested,
      directiveAck,
      perMessageQueueMode,
      perMessageQueueOptions,
    },
  };
}
