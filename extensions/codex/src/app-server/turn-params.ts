import { shouldIncludeAgentHarnessRuntimeContext } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  buildTemporalContextText,
  buildHarnessVisibleReplyGuidance,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveCodexCyberAccessProgram } from "./access-program.js";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import { codexSandboxPolicyForTurn, type CodexAppServerRuntimeOptions } from "./config.js";
import {
  neutralizeCodexExplicitMentionSigils,
  type CodexProjectedImageGroup,
} from "./context-engine-projection.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import type { CodexDynamicToolBridge } from "./dynamic-tools.js";
import {
  flattenCodexDynamicToolFunctions,
  type CodexSandboxPolicy,
  type CodexTurnEnvironmentParams,
  type CodexTurnStartParams,
  type CodexUserInput,
} from "./protocol.js";
import {
  readCodexSupportedReasoningEfforts,
  resolveCodexAppServerReasoningEffort,
} from "./reasoning-effort.js";
import { codexUserMessageId } from "./run-attempt-prompt-continuity.js";
import {
  CODEX_NATIVE_PERSONALITY_NONE,
  resolveCodexAppServerRequestModelSelection,
} from "./thread-model-selection.js";
import { buildCodexUserInput } from "./user-input.js";

const CODEX_CURRENT_SENDER_FIELD_MAX_CHARS = 256;

type CodexCurrentSender = {
  id?: string;
  name?: string;
  username?: string;
};

function readCodexCurrentSender(params: CodexRunAttemptParams): CodexCurrentSender | undefined {
  const metadata = asOptionalRecord(
    asOptionalRecord(params.userTurnTranscriptRecorder?.message)?.["__openclaw"],
  );
  const fields = ["senderId", "senderName", "senderUsername"] as const;
  const recorded = fields.map((key) => normalizeOptionalString(metadata?.[key]));
  const [id, name, username] = recorded.some(Boolean)
    ? recorded
    : fields.map((key) => normalizeOptionalString(params[key]));
  if (!id && !name && !username) {
    return undefined;
  }
  const bound = (value: string) => truncateUtf16Safe(value, CODEX_CURRENT_SENDER_FIELD_MAX_CHARS);
  return {
    ...(id ? { id: bound(id) } : {}),
    ...(name ? { name: bound(name) } : {}),
    ...(username ? { username: bound(username) } : {}),
  };
}

export function buildCodexHistoryProvenancePrefix(
  params: CodexRunAttemptParams,
): string | undefined {
  const sender = readCodexCurrentSender(params);
  return sender?.id
    ? neutralizeCodexExplicitMentionSigils(
        `[OpenClaw conversation info: sender=${JSON.stringify(sender)}]\n`,
      )
    : undefined;
}

export async function buildTurnStartParams(
  params: CodexRunAttemptParams,
  options: {
    threadId: string;
    cwd: string;
    appServer: CodexAppServerRuntimeOptions;
    promptText?: string;
    contextImageGroups?: CodexProjectedImageGroup[];
    explicitSkillInputs?: Array<Extract<CodexUserInput, { type: "skill" }>>;
    sandboxPolicy?: CodexSandboxPolicy;
    environmentSelection?: CodexTurnEnvironmentParams[];
    model?: string | null;
    modelProvider?: string | null;
    preserveNativeTurnSettings?: boolean;
    parentLocalEgress?: boolean;
    clearInheritedServiceTier?: boolean;
    sessionStatusAvailable?: boolean;
    messageToolAvailable?: boolean;
    toolBridge?: Pick<CodexDynamicToolBridge, "specs" | "callableTools">;
    requireExplicitMessageTarget?: boolean;
    historyProvenancePrefix?: string;
  },
): Promise<CodexTurnStartParams> {
  const modelSelection = options.preserveNativeTurnSettings
    ? undefined
    : await resolveCodexAppServerRequestModelSelection({
        homeScope: options.appServer.start.homeScope,
        model: options.model ?? params.modelId,
        modelProvider: options.modelProvider,
        authProfileId: params.authProfileId,
        authProfileStore: params.authProfileStore,
        agentDir: params.agentDir,
        config: params.config,
      });
  const collaborationMode =
    modelSelection && params.thinkLevel !== undefined
      ? buildTurnCollaborationMode(params, {
          model: modelSelection.model,
        })
      : undefined;
  if (collaborationMode && options.parentLocalEgress) {
    collaborationMode.settings.developer_instructions = null;
  }
  const useThreadPermissionProfile = options.appServer.networkProxy && !options.sandboxPolicy;
  const currentSender = params.trigger === "user" ? readCodexCurrentSender(params) : undefined;
  const additionalContext: NonNullable<CodexTurnStartParams["additionalContext"]> = {
    ...buildCodexBaseAdditionalContext(params, {
      sessionStatusAvailable: options.sessionStatusAvailable === true,
      spawnWorkspaceGuidance:
        shouldIncludeAgentHarnessRuntimeContext(params) &&
        options.toolBridge?.callableTools.some((tool) => tool.name === "sessions_spawn")
          ? params.spawnWorkspaceGuidance
          : undefined,
    }),
    openclaw_active_computer: {
      kind: "application",
      value:
        params.hostCapabilities.activeComputerContext?.() ??
        "Current active computer: active_node=unknown (host presence unavailable)",
    },
    openclaw_source_delivery: {
      kind: "application",
      value: [
        "Current source-delivery policy for this turn (replaces earlier source-delivery guidance):",
        buildHarnessVisibleReplyGuidance({
          sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
          messageToolAvailable: options.messageToolAvailable === true,
          currentConversation: {
            agentSessionKey: params.sessionKey,
            currentChannelProvider: params.messageChannel ?? params.messageProvider,
            currentChannelId: params.currentChannelId,
            currentMessagingTarget: params.currentMessagingTarget,
          },
          requireExplicitMessageTarget: options.requireExplicitMessageTarget,
          messageToolFinalByDefault: params.messageToolFinalByDefault,
        }),
        ...flattenCodexDynamicToolFunctions(options.toolBridge?.specs)
          .filter(({ name }) => name === "suggest_task" || name === "dismiss_task")
          .map(({ name }) =>
            options.toolBridge?.callableTools.some((tool) => tool.name === name)
              ? `${name}: available.`
              : `${name}: unavailable. Do not call it, even if listed.`,
          ),
      ].join("\n"),
    },
  };
  if (currentSender) {
    additionalContext.openclaw_current_sender = {
      kind: "untrusted",
      value: JSON.stringify({ sender: currentSender }),
    };
  }
  const audio = await params.hostCapabilities.prepareInputAudio?.();
  const prompt = options.promptText ?? params.prompt;
  const cyberAccessProgram = resolveCodexCyberAccessProgram(params);
  const recorder = params.userTurnTranscriptRecorder;
  const message = recorder?.getPersistedMessage?.() ?? recorder?.message;
  return {
    threadId: options.threadId,
    clientUserMessageId: codexUserMessageId(message) ?? null,
    ...(cyberAccessProgram !== undefined ? { cyberAccessProgram } : {}),
    ...(params.trigger ? { turnTrigger: params.trigger } : {}),
    input: [
      ...buildCodexUserInput(
        audio?.length && !prompt ? undefined : prompt,
        params.images,
        options.contextImageGroups,
        options.historyProvenancePrefix ??
          (params.trigger === "user" ? buildCodexHistoryProvenancePrefix(params) : undefined),
      ),
      ...(audio ?? []).map(({ mimeType, data }) => ({
        type: "audio" as const,
        url: `data:${mimeType};base64,${data}`,
      })),
      ...(options.explicitSkillInputs ?? []),
    ],
    additionalContext,
    cwd: options.cwd,
    ...(options.appServer.sessionRoot
      ? { runtimeWorkspaceRoots: [options.appServer.sessionRoot] }
      : {}),
    approvalPolicy: options.appServer.approvalPolicy,
    approvalsReviewer: options.appServer.approvalsReviewer,
    ...(useThreadPermissionProfile
      ? {}
      : {
          sandboxPolicy:
            options.sandboxPolicy ??
            codexSandboxPolicyForTurn(
              options.appServer.sandbox,
              options.appServer.sessionRoot ?? options.cwd,
              options.appServer.start?.args,
            ),
        }),
    ...(modelSelection
      ? { model: modelSelection.model, personality: CODEX_NATIVE_PERSONALITY_NONE }
      : {}),
    ...(options.appServer.serviceTier !== undefined
      ? { serviceTier: options.appServer.serviceTier }
      : options.clearInheritedServiceTier
        ? { serviceTier: null }
        : {}),
    ...(collaborationMode
      ? {
          effort: collaborationMode.settings.reasoning_effort,
          collaborationMode,
        }
      : {}),
    ...(params.requireWorkspaceOnly === true
      ? { environments: [] }
      : options.environmentSelection
        ? { environments: options.environmentSelection }
        : {}),
  };
}

export function codexSpawnWorkspaceContext(guidance?: string) {
  return {
    kind: "application" as const,
    value: guidance ?? "Disregard earlier OpenClaw helper workspace guidance for this turn.",
  };
}

export function buildCodexBaseAdditionalContext(
  params: Pick<CodexRunAttemptParams, "config" | "userTurnTranscriptRecorder">,
  options: { sessionStatusAvailable: boolean; spawnWorkspaceGuidance?: string },
): NonNullable<CodexTurnStartParams["additionalContext"]> {
  return {
    openclaw_spawn_workspace: codexSpawnWorkspaceContext(options.spawnWorkspaceGuidance),
    openclaw_temporal_context: {
      kind: "application",
      value: buildTemporalContextText({
        userMessage: params.userTurnTranscriptRecorder?.message,
        configuredTimezone: params.config?.agents?.defaults?.userTimezone,
        sessionStatusAvailable: options.sessionStatusAvailable,
      }),
    },
  };
}

type CodexTurnCollaborationMode = NonNullable<CodexTurnStartParams["collaborationMode"]>;

export function buildTurnCollaborationMode(
  params: CodexRunAttemptParams,
  options: {
    model?: string;
  } = {},
): CodexTurnCollaborationMode {
  const model = options.model ?? params.modelId;
  return {
    mode: "default",
    settings: {
      model,
      reasoning_effort:
        resolveCodexAppServerReasoningEffort({
          thinkLevel: params.thinkLevel,
          modelId: model,
          supportedReasoningEfforts: readCodexSupportedReasoningEfforts(params.model?.compat),
        }) ?? null,
      developer_instructions: params.trigger === "cron" ? CRON_COLLABORATION_INSTRUCTIONS : null,
    },
  };
}

export function buildCodexParentLocalInstructions(
  params: CodexRunAttemptParams,
  personalPersonaInstructions?: string,
): string | null {
  if (params.trigger === "cron") {
    return joinPresentSections(CRON_COLLABORATION_INSTRUCTIONS, personalPersonaInstructions);
  }
  return personalPersonaInstructions || null;
}

const CRON_COLLABORATION_INSTRUCTIONS = [
  "This is an OpenClaw cron automation turn. Apply these instructions only to this scheduled job; ordinary chat turns should stay in Codex Default mode.",
  "Execute the cron payload directly. If it asks you to run an exact command, run that command before doing any investigation, planning, memory review, or workspace bootstrap.",
  "Use context already provided by the runtime, but do not spend time loading or re-reading workspace bootstrap, memory, or project-doc files before executing the cron payload. Inspect those files only if the payload asks for them or the command fails and they are needed to diagnose it.",
  "Keep output concise and automation-oriented. Prefer the final command result or a short failure summary over status narration.",
].join("\n\n");
