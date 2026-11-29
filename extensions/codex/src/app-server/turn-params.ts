import {
  buildTemporalContextText,
  buildHarnessVisibleReplyGuidance,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveCodexCyberAccessProgram } from "./access-program.js";
import { codexSandboxPolicyForTurn, type CodexAppServerRuntimeOptions } from "./config.js";
import {
  neutralizeCodexExplicitMentionSigils,
  type CodexProjectedImageGroup,
} from "./context-engine-projection.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import type {
  CodexSandboxPolicy,
  CodexTurnEnvironmentParams,
  CodexTurnStartParams,
  CodexUserInput,
} from "./protocol.js";
import {
  readCodexSupportedReasoningEfforts,
  resolveCodexAppServerReasoningEffort,
} from "./reasoning-effort.js";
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

function readCodexCurrentSender(params: EmbeddedRunAttemptParams): CodexCurrentSender | undefined {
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
  params: EmbeddedRunAttemptParams,
): string | undefined {
  const sender = readCodexCurrentSender(params);
  // A label is not identity. Native thread history must only attach provenance
  // when OpenClaw supplied a stable sender id, matching generic compaction.
  return sender?.id
    ? neutralizeCodexExplicitMentionSigils(
        `[OpenClaw conversation info: sender=${JSON.stringify(sender)}]\n`,
      )
    : undefined;
}

/**
 * Input origin for this turn's constructed tools. Run params carry only an
 * explicit producer origin, while an ordinary channel turn records its origin on
 * the admitted input, so tools read that record instead of seeing no origin at
 * all. A turn with neither fact keeps the origin absent: plugin policy that
 * requires a verified origin still fails closed.
 */
export function resolveCodexAdmittedInputProvenance(
  params: Pick<EmbeddedRunAttemptParams, "inputProvenance" | "userTurnTranscriptRecorder">,
): EmbeddedRunAttemptParams["inputProvenance"] {
  if (params.inputProvenance) {
    return params.inputProvenance;
  }
  const recorder = params.userTurnTranscriptRecorder;
  const admitted = recorder?.message ?? recorder?.getPendingInputMessage?.();
  return admitted?.provenance;
}

export async function buildTurnStartParams(
  params: EmbeddedRunAttemptParams,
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
  const collaborationMode = modelSelection
    ? buildTurnCollaborationMode(params, {
        model: modelSelection.model,
      })
    : undefined;
  if (collaborationMode && options.parentLocalEgress) {
    // Catalog collaboration stays native; parent-local context exists only at inference egress.
    collaborationMode.settings.developer_instructions = null;
  }
  const useThreadPermissionProfile = options.appServer.networkProxy && !options.sandboxPolicy;
  const currentSender = params.trigger === "user" ? readCodexCurrentSender(params) : undefined;
  // Codex emits only changed values and cannot retract omitted fragments from model history.
  // Always send configured-or-host context so warm threads see rollover and removed overrides.
  const additionalContext: NonNullable<CodexTurnStartParams["additionalContext"]> = {
    ...buildCodexTemporalAdditionalContext(params, {
      sessionStatusAvailable: options.sessionStatusAvailable === true,
    }),
    // Codex emits changed context only. Unknown must replace a disconnected Mac's hint.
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
      ].join("\n"),
    },
  };
  // Untrusted context exposes authenticated attribution without promoting human-controlled labels.
  if (currentSender) {
    additionalContext.openclaw_current_sender = {
      kind: "untrusted",
      value: JSON.stringify({ sender: currentSender }),
    };
  }
  if (params.permissionChange?.notice) {
    // Application context is a developer message in Codex 0.151.0 and also
    // reaches native-preserved threads without overriding their turn settings.
    additionalContext.openclaw_permission_change = {
      kind: "application",
      value: params.permissionChange.notice,
    };
  }
  const cyberAccessProgram = resolveCodexCyberAccessProgram(params);
  return {
    threadId: options.threadId,
    ...(cyberAccessProgram !== undefined ? { cyberAccessProgram } : {}),
    ...(params.trigger ? { turnTrigger: params.trigger } : {}),
    // codex-rs/app-server-protocol/src/protocol/v2/turn.rs:292-324 at 91d6f48992ad defines
    // UserInput::Skill; skills/src/selection.rs:60-92 blocks those names from duplicate text
    // selection while leaving unmatched Codex-native-only names scannable.
    input: [
      ...buildCodexUserInput(
        options.promptText ?? params.prompt,
        params.images,
        options.contextImageGroups,
        options.historyProvenancePrefix ??
          (params.trigger === "user" ? buildCodexHistoryProvenancePrefix(params) : undefined),
      ),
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
    // Codex distinguishes an omitted native default from explicitly clearing
    // an OpenClaw-owned priority override left on this exact warm session.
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

export function buildCodexTemporalAdditionalContext(
  params: Pick<EmbeddedRunAttemptParams, "config">,
  options: { sessionStatusAvailable: boolean },
): NonNullable<CodexTurnStartParams["additionalContext"]> {
  return {
    openclaw_temporal_context: {
      kind: "application",
      value: buildTemporalContextText({
        configuredTimezone: params.config?.agents?.defaults?.userTimezone,
        sessionStatusAvailable: options.sessionStatusAvailable,
      }),
    },
  };
}

type CodexTurnCollaborationMode = NonNullable<CodexTurnStartParams["collaborationMode"]>;

export function buildTurnCollaborationMode(
  params: EmbeddedRunAttemptParams,
  options: {
    model?: string;
  } = {},
): CodexTurnCollaborationMode {
  const model = options.model ?? params.modelId;
  return {
    mode: "default",
    settings: {
      model,
      reasoning_effort: resolveCodexAppServerReasoningEffort({
        thinkLevel: params.thinkLevel,
        modelId: model,
        supportedReasoningEfforts: readCodexSupportedReasoningEfforts(params.model?.compat),
      }),
      developer_instructions: params.trigger === "cron" ? CRON_COLLABORATION_INSTRUCTIONS : null,
    },
  };
}

/** Stable shared context rides the cached thread carrier; only the personal overlay stays parent-local. */
export function buildCodexParentLocalInstructions(
  params: EmbeddedRunAttemptParams,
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
