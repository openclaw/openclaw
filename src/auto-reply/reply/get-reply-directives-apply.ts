import type { ModelContextTokenProjection } from "../../agents/context-resolution.js";
import { resolveModelContextTokenProjection } from "../../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import { modelKey } from "../../agents/model-selection.js";
import { resolveStickyModelSelectionScope } from "../../agents/sticky-model-selection.js";
import type { SessionEntry, SessionScope } from "../../config/sessions/types.js";
import type { AgentConfig } from "../../config/types.agents.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import {
  isModelSelectionLocked,
  MODEL_SELECTION_LOCKED_MESSAGE,
} from "../../sessions/model-overrides.js";
import { readSessionInputProfileId } from "../../sessions/session-participant-input.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { hasNumericProfileSuffix } from "../model.js";
import type { MsgContext } from "../templating.js";
import type { ElevatedLevel } from "../thinking.js";
import type { ReplyPayload } from "../types.js";
import type { CommandContext } from "./commands-types.js";
import { maybeHandleUnexpectedDirectiveArguments } from "./directive-handling.arguments.js";
import { isDirectiveOnly } from "./directive-handling.directive-only.js";
import { resolveModelRuntimeDirective } from "./directive-handling.model-runtime.js";
import { resolveModelSelectionFromDirective } from "./directive-handling.model-selection.js";
import type { HandleDirectiveOnlyParams } from "./directive-handling.params.js";
import { hasSessionDirectives, type InlineDirectives } from "./directive-handling.parse.js";
import { formatModelSelectionScopeAck } from "./directive-handling.shared.js";
import { clearInlineDirectives } from "./get-reply-directives-utils.js";
import type { createModelSelectionState } from "./model-selection.js";
import type { ReplyPreRunRejectionCode } from "./reply-operation-run-state.js";
import { assertReplyPreprocessingActive } from "./reply-preprocessing-abort.js";
import type { TypingController } from "./typing.js";

type AgentDefaults = NonNullable<OpenClawConfig["agents"]>["defaults"];

const commandsStatusLoader = createLazyImportLoader(() => import("./commands-status.runtime.js"));
const directiveLevelsLoader = createLazyImportLoader(
  () => import("./directive-handling.levels.js"),
);
const directiveImplLoader = createLazyImportLoader(() => import("./directive-handling.impl.js"));
const directivePersistLoader = createLazyImportLoader(
  () => import("../../model-picker/apply-session-model-selection.js"),
);

type ApplyDirectiveResult =
  | {
      kind: "reply";
      reply: ReplyPayload | ReplyPayload[] | undefined;
      preRunRejection?: ReplyPreRunRejectionCode;
    }
  | {
      kind: "continue";
      directives: InlineDirectives;
      provider: string;
      model: string | undefined;
      contextTokens: number;
      contextTokenProjection?: ModelContextTokenProjection;
      directiveAck?: ReplyPayload;
      perMessageQueueMode?: InlineDirectives["queueMode"];
      perMessageQueueOptions?: Pick<InlineDirectives, "debounceMs" | "cap" | "dropPolicy">;
    };

export async function applyInlineDirectiveOverrides(params: {
  ctx: MsgContext;
  abortSignal?: AbortSignal;
  cfg: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  agentCfg: AgentDefaults;
  agentEntry?: AgentConfig;
  sessionEntry: SessionEntry;
  sessionStore: Record<string, SessionEntry>;
  sessionKey: string;
  runtimePolicySessionKey: string;
  storePath?: string;
  sessionScope: SessionScope | undefined;
  isGroup: boolean;
  allowTextCommands: boolean;
  command: CommandContext;
  directives: InlineDirectives;
  elevatedEnabled: boolean;
  elevatedAllowed: boolean;
  elevatedFailures: Array<{ gate: string; key: string }>;
  defaultProvider: string;
  defaultModel: string | undefined;
  aliasIndex: HandleDirectiveOnlyParams["aliasIndex"];
  provider: string;
  model: string | undefined;
  modelState: Awaited<ReturnType<typeof createModelSelectionState>>;
  initialModelLabel: string;
  formatModelSwitchEvent: (label: string, alias?: string) => string;
  resolvedElevatedLevel: ElevatedLevel;
  defaultActivation: () => "always" | "mention";
  contextTokens: number;
  contextTokenProjection?: ModelContextTokenProjection;
  effectiveModelDirective?: string;
  typing: TypingController;
}): Promise<ApplyDirectiveResult> {
  const {
    ctx,
    cfg,
    agentId,
    agentDir,
    agentCfg,
    agentEntry,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    isGroup,
    allowTextCommands,
    command,
    defaultProvider,
    defaultModel,
    aliasIndex,
    modelState,
    initialModelLabel,
    defaultActivation,
    typing,
    effectiveModelDirective,
  } = params;
  const directiveRejection = (
    code: ReplyPreRunRejectionCode,
    text: string,
  ): ApplyDirectiveResult => {
    typing.cleanup();
    return { kind: "reply", reply: { text, isError: true }, preRunRejection: code };
  };
  const requesterProfileId = readSessionInputProfileId(ctx);
  let { directives, provider, model, contextTokens, contextTokenProjection } = params;
  let directiveAck: ReplyPayload | undefined;
  let selectionCatalog = modelState.allowedModelCatalog;

  if (modelState.resetModelOverrideReason) {
    if (directives.hasModelDirective && directives.rawModelProfile !== undefined) {
      return directiveRejection(
        "model-selection-rejected",
        "This chat’s saved model is unavailable. Choose both the model and account with /model <provider/model>@<profile-id> -s.",
      );
    }
    function formatModelOverrideResetEvent(): string {
      const rejectedRef = modelState.resetModelOverrideRef;
      const reason = modelState.resetModelOverrideReason;
      if (reason === "temporarily-unavailable") {
        const subject = rejectedRef
          ? `Model override ${rejectedRef}`
          : "Your pinned model override";
        return `${subject} is temporarily unavailable (model catalog is still loading); using ${initialModelLabel} for this turn. Your pinned model is unchanged.`;
      }
      if (reason === "stale") {
        if (rejectedRef) {
          return `Stored model override ${rejectedRef} is stale for this session; reverted to ${initialModelLabel}. Pick a model again with /model if you still want to override the default.`;
        }
        return `Stored model override is stale for this session; reverted to ${initialModelLabel}.`;
      }
      if (rejectedRef) {
        const policyPath = modelState.modelPolicyConfigPath ?? "modelPolicy.allow";
        const repairPath = modelState.modelPolicyRepairConfigPath ?? "modelPolicy.allow";
        return `Model override ${rejectedRef} is not allowed for this agent by ${policyPath}; reverted to ${initialModelLabel}. Add ${rejectedRef} to ${repairPath} or pick an allowed model with /model list.`;
      }
      return `Model override not allowed for this agent; reverted to ${initialModelLabel}.`;
    }
    enqueueSystemEvent(formatModelOverrideResetEvent(), {
      sessionKey: resolveSystemEventQueueKey(sessionKey, agentId),
      contextKey: `model:reset:${initialModelLabel}`,
    });
  }

  if (!command.isAuthorizedSender) {
    directives = clearInlineDirectives(directives.cleaned);
  }

  // Compact client picks used sessions.patch before chat took over profile validation.
  const compactClientPick =
    directives.hasModelDirective &&
    isInternalMessageChannel(ctx.Provider ?? ctx.Surface) &&
    (directives.rawModelProfile !== undefined ||
      hasNumericProfileSuffix(directives.rawModelDirective)) &&
    /^\/model(?:\s+|:\s*)\S+$/iu.test(command.commandBodyNormalized.trim());
  const modelSelectionScope = resolveStickyModelSelectionScope({
    cfg,
    scope: directives.modelScope ?? (compactClientPick ? "session" : undefined),
  });
  const canWriteModelDefaults = Array.isArray(ctx.GatewayClientScopes)
    ? ctx.GatewayClientScopes.includes("operator.admin")
    : command.senderIsOwner;
  const stickyModelSelectionTarget =
    canWriteModelDefaults && modelSelectionScope === "agent"
      ? ("agent" as const)
      : canWriteModelDefaults && modelSelectionScope === "global"
        ? ("defaults" as const)
        : undefined;
  const canPersistStickyModelSelection = modelSelectionScope !== "session" && canWriteModelDefaults;

  if (directives.modelScopeConflict) {
    return directiveRejection("model-scope-conflict", "Use only one model scope option.");
  }

  if (
    (directives.modelScope === "agent" || directives.modelScope === "global") &&
    !canWriteModelDefaults
  ) {
    return directiveRejection(
      "model-scope-not-authorized",
      "Agent and global model defaults require owner authority or operator.admin scope.",
    );
  }

  const resolveEffectiveModelSelection = () =>
    resolveModelSelectionFromDirective({
      directives: {
        ...directives,
        rawModelDirective: effectiveModelDirective,
      },
      cfg,
      agentDir,
      defaultProvider,
      defaultModel,
      aliasIndex,
      modelPolicy: modelState.modelPolicy,
      operatorAuthority: modelState.operatorAuthority,
      allowedModelKeys: modelState.allowedModelKeys,
      agentId,
      requesterProfileId,
    });
  if (
    directives.hasModelDirective &&
    effectiveModelDirective &&
    isModelSelectionLocked(sessionEntry)
  ) {
    const lockedModelResolution = await resolveEffectiveModelSelection();
    if (lockedModelResolution.modelSelection) {
      return directiveRejection("model-selection-locked", MODEL_SELECTION_LOCKED_MESSAGE);
    }
  }

  const hasAnyDirective = hasSessionDirectives(directives) || directives.hasStatusDirective;

  if (!hasAnyDirective && !modelState.resetModelOverride && !modelState.resetModelOverrideReason) {
    return {
      kind: "continue",
      directives,
      provider,
      model,
      contextTokens,
      contextTokenProjection,
    };
  }

  if (directives.command?.name === "model") {
    const unexpectedArguments = maybeHandleUnexpectedDirectiveArguments(directives);
    if (unexpectedArguments) {
      typing.cleanup();
      return {
        kind: "reply",
        reply: unexpectedArguments,
        preRunRejection: "session-directive-rejected",
      };
    }
  }

  const directiveOnly = isDirectiveOnly({
    directives,
    cleanedBody: directives.cleaned,
    ctx,
    cfg,
    agentId,
    isGroup,
  });

  const handleDirectives = async (
    persistenceState?: NonNullable<HandleDirectiveOnlyParams["persistenceState"]>,
  ) => {
    let rejected = false;
    assertReplyPreprocessingActive(params.abortSignal);
    const currentLevels = await (
      await directiveLevelsLoader.load()
    ).resolveCurrentDirectiveLevels({
      sessionEntry,
      agentEntry,
      agentCfg,
      resolveDefaultThinkingLevel:
        !persistenceState || directives.hasThinkDirective
          ? () => {
              assertReplyPreprocessingActive(params.abortSignal);
              return racePromiseWithAbortSignal(
                modelState.resolveDefaultThinkingLevel(),
                params.abortSignal,
              );
            }
          : async () => undefined,
    });
    assertReplyPreprocessingActive(params.abortSignal);
    const thinkingCatalog = await racePromiseWithAbortSignal(
      modelState.resolveThinkingCatalog(),
      params.abortSignal,
    );
    assertReplyPreprocessingActive(params.abortSignal);
    const reply = await (
      await directiveImplLoader.load()
    ).handleDirectiveOnly({
      ...params,
      directives,
      modelPolicy: modelState.modelPolicy,
      operatorAuthority: modelState.operatorAuthority,
      allowedModelKeys: modelState.allowedModelKeys,
      allowedModelCatalog: modelState.allowedModelCatalog,
      resetModelOverride: modelState.resetModelOverride,
      provider,
      model,
      canPersistStickyModelSelection,
      ...(stickyModelSelectionTarget ? { stickyModelSelectionTarget } : {}),
      ...currentLevels,
      resolveThinkingCatalog: modelState.resolveThinkingCatalog,
      thinkingCatalog,
      messageProvider: ctx.Provider,
      surface: ctx.Surface,
      gatewayClientScopes: ctx.GatewayClientScopes,
      commandAuthorized: command.isAuthorizedSender,
      senderIsOwner: command.senderIsOwner,
      onRejection: () => {
        rejected = true;
      },
      ...(persistenceState ? { persistenceState } : {}),
    });
    return { reply, rejected, currentLevels, thinkingCatalog };
  };

  if (directiveOnly) {
    if (!command.isAuthorizedSender) {
      typing.cleanup();
      return { kind: "reply", reply: undefined };
    }
    if (
      directives.hasModelDirective &&
      !hasSessionDirectives(directives, "model") &&
      !directives.hasStatusDirective &&
      effectiveModelDirective
    ) {
      const modelResolution = await resolveEffectiveModelSelection();
      if (modelResolution.errorText) {
        return directiveRejection("model-selection-rejected", modelResolution.errorText);
      }
      const modelSelection = modelResolution.modelSelection;
      if (modelSelection) {
        const runtime = resolveModelRuntimeDirective({
          rawRuntime: directives.rawModelRuntime,
          provider: modelSelection.provider,
          previousProvider: provider,
          model: modelSelection.model,
          previousModel: model,
          cfg,
          sessionEntry,
        });
        if (runtime.kind === "invalid") {
          return directiveRejection("model-runtime-invalid", runtime.errorText);
        }
        const applied = await (
          await directivePersistLoader.load()
        ).applySessionModelSelectionInternal(
          {
            cfg,
            ctx,
            agentId,
            sessionKey,
            storePath,
            sessionEntry,
            sessionStore,
            defaultProvider,
            defaultModel,
            currentProvider: provider,
            currentModel: model,
            modelPolicy: modelState.modelPolicy,
            operatorAuthority: modelState.operatorAuthority,
            modelCatalog: modelState.allowedModelCatalog,
            thinkingCatalog: modelState.allowedModelCatalog,
            canPersistStickyModelSelection,
            validateAuthProfileSelection: modelResolution.validateAuthProfileSelection,
            ...(stickyModelSelectionTarget ? { stickyModelSelectionTarget } : {}),
            request: {
              ...modelSelection,
              profileOverride: modelResolution.profileOverride,
              runtime: directives.rawModelRuntime ? runtime : { kind: "unchanged" },
            },
            patchModel: effectiveModelDirective,
            markLiveSwitchPending: true,
          },
          "command",
        );
        if (applied.status === "rejected" || applied.status === "conflict") {
          return directiveRejection(`model-selection-${applied.status}`, applied.message);
        }
        const parts = [
          formatModelSelectionScopeAck({
            selection: {
              ...modelSelection,
              provider: applied.provider,
              model: applied.model,
              isDefault: sessionEntry.modelOverrideSource === "default",
            },
            configuredDefaultUpdate: applied.configuredDefaultUpdate,
            ...(stickyModelSelectionTarget ? { stickyModelSelectionTarget } : {}),
          }),
          applied.runtimeChange?.kind === "clear"
            ? "Runtime reset to configured policy."
            : applied.runtimeChange?.kind === "set"
              ? `Runtime set to ${applied.runtimeChange.runtime} for this session.`
              : undefined,
          modelResolution.profileOverride
            ? `Auth profile set to ${modelResolution.profileOverride}.`
            : undefined,
        ].filter(Boolean);
        typing.cleanup();
        return { kind: "reply", reply: { text: parts.join(" ") } };
      }
    }
    const {
      reply: directiveReply,
      rejected,
      currentLevels,
      thinkingCatalog,
    } = await handleDirectives();
    const preRunRejection = rejected ? "session-directive-rejected" : undefined;
    const {
      currentThinkLevel: resolvedDefaultThinkLevel,
      currentVerboseLevel,
      currentReasoningLevel,
    } = currentLevels;
    let statusReply: ReplyPayload | undefined;
    if (directives.hasStatusDirective && allowTextCommands && command.isAuthorizedSender) {
      const { buildStatusReply } = await commandsStatusLoader.load();
      const targetSessionEntry = sessionStore[sessionKey] ?? sessionEntry;
      statusReply = await buildStatusReply({
        ...params,
        sessionEntry: targetSessionEntry,
        parentSessionKey: targetSessionEntry?.parentSessionKey ?? ctx.ParentSessionKey,
        provider,
        model,
        contextTokens,
        thinkingCatalog,
        resolvedThinkLevel: resolvedDefaultThinkLevel,
        thinkingExplicit:
          directives.thinkLevel !== undefined || targetSessionEntry?.thinkingLevel !== undefined,
        resolvedVerboseLevel: currentVerboseLevel ?? "off",
        resolvedReasoningLevel: currentReasoningLevel ?? "off",
        resolveDefaultThinkingLevel: async () => resolvedDefaultThinkLevel,
        defaultGroupActivation: defaultActivation,
        mediaDecisions: ctx.MediaUnderstandingDecisions,
      });
    }
    typing.cleanup();
    return {
      kind: "reply",
      reply:
        statusReply?.text && directiveReply?.text
          ? { text: `${directiveReply.text}\n${statusReply.text}` }
          : (statusReply ?? directiveReply),
      preRunRejection,
    };
  }

  if (hasAnyDirective && command.isAuthorizedSender) {
    const persistenceState: NonNullable<HandleDirectiveOnlyParams["persistenceState"]> = {
      outcome: { kind: "pending", provider, model },
    };
    directiveAck = (await handleDirectives(persistenceState)).reply;
    if (persistenceState.outcome.kind === "rejected") {
      return directiveRejection("session-directive-rejected", persistenceState.outcome.errorText);
    }
    ({ provider, model } = persistenceState.outcome);
    selectionCatalog = persistenceState.outcome.modelCatalog ?? selectionCatalog;
  }

  const selectedCatalogEntry = model
    ? selectionCatalog.find(
        (entry) => modelKey(entry.provider, entry.id) === modelKey(provider, model),
      )
    : undefined;
  contextTokenProjection = resolveModelContextTokenProjection({
    cfg,
    allowAsyncLoad: false,
    provider,
    model,
    modelContextWindow: selectedCatalogEntry?.contextWindow,
    modelContextTokens: selectedCatalogEntry?.contextTokens,
  });
  contextTokens = contextTokenProjection.contextTokens ?? DEFAULT_CONTEXT_TOKENS;

  const perMessageQueueMode =
    directives.hasQueueDirective && !directives.queueReset ? directives.queueMode : undefined;
  const perMessageQueueOptions =
    directives.hasQueueDirective && !directives.queueReset
      ? {
          debounceMs: directives.debounceMs,
          cap: directives.cap,
          dropPolicy: directives.dropPolicy,
        }
      : undefined;

  return {
    kind: "continue",
    directives,
    provider,
    model,
    contextTokens,
    contextTokenProjection,
    directiveAck,
    perMessageQueueMode,
    perMessageQueueOptions,
  };
}
