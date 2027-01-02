import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ActiveMediaModel } from "../../../packages/media-understanding-common/src/active-model.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { prepareConversationCapabilityProfile } from "../../agents/conversation-capability-profile.js";
import { projectConversationToolNames } from "../../agents/conversation-tool-policy-pipeline.js";
import { resolveSandboxRuntimeStatusAsync } from "../../agents/sandbox/runtime-status.js";
import { resolveEffectiveToolFsRootExpansionAllowed } from "../../agents/tool-fs-policy.js";
import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { ApplyMediaUnderstandingResult } from "../../media-understanding/apply.js";
import type { MediaExecutionContext } from "../../media-understanding/provider-execution.js";
import { ORIGINAL_AUDIO_FACT } from "../../media/media-facts.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import {
  createExactToolMatcher,
  isExactToolGrant,
  toolGrantNames,
  type ToolGrant,
} from "../../shared/tool-grant.js";
import { waitForAgentInputAdmission } from "../../state/agent-database-preparation-context.js";
import { resolveCommandTurnTargetSessionKey } from "../command-turn-context.js";
import type { RuntimeMsgContext as MsgContext } from "../templating.js";
import { hasInboundAudio, hasInboundMediaForUnderstanding } from "./inbound-media.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import { assertPreparedConversationBindingRouteCurrent } from "./session-conversation-binding.js";

const mediaUnderstandingApplyRuntimeLoader = createLazyImportLoader(
  () => import("../../media-understanding/apply.runtime.js"),
);
const linkUnderstandingApplyRuntimeLoader = createLazyImportLoader(
  () => import("../../link-understanding/apply.runtime.js"),
);

export function hasLinkCandidate(ctx: MsgContext): boolean {
  const message = ctx.agentText;
  return Boolean(message && /\bhttps?:\/\/\S+/i.test(message));
}

export async function applyMediaUnderstandingIfNeeded(params: {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  activeModel?: ActiveMediaModel;
  execution?: MediaExecutionContext;
  processingMode?: "audio-only" | "files-only" | "audio-and-files";
  selfServeLocalPaths?: boolean;
  restrictToConfiguredAudio?: boolean;
  attachNativeAudio?: boolean;
  signal?: AbortSignal;
  recordAudioApiKeyFailures?: UserTurnTranscriptRecorder["recordAudioApiKeyFailures"];
}): Promise<ApplyMediaUnderstandingResult | undefined> {
  if (!hasInboundMediaForUnderstanding(params.ctx)) {
    return undefined;
  }
  try {
    const { applyMediaUnderstanding } = await mediaUnderstandingApplyRuntimeLoader.load();
    const audio = params.cfg.tools?.media?.audio;
    const processingMode = params.restrictToConfiguredAudio
      ? hasInboundAudio(params.ctx) && audio && audio.enabled !== false
        ? "audio-and-files"
        : "files-only"
      : params.processingMode;
    const attachOriginals = async () => {
      if (params.attachNativeAudio && (audio?.native === "all" || audio?.native === "quoted")) {
        const { attachNativeAudio } = await mediaUnderstandingApplyRuntimeLoader.load();
        await attachNativeAudio(params);
      }
    };
    if (audio?.enabled === false) {
      await attachOriginals();
    }
    const result = await applyMediaUnderstanding({ ...params, processingMode });
    if (audio?.enabled !== false) {
      await attachOriginals();
    }
    if (params.recordAudioApiKeyFailures) {
      const audioDecision = params.ctx.MediaUnderstandingDecisions?.findLast(
        (decision) => decision.capability === "audio",
      );
      const failures = (params.ctx.media ?? []).flatMap((fact, index) => {
        const disposition = audioDecision?.attachmentDispositions?.[index];
        const original = fact[ORIGINAL_AUDIO_FACT] ?? fact;
        const reference = original.url ?? original.path;
        return fact.source !== "quote" &&
          reference &&
          disposition?.kind === "failed" &&
          disposition.apiKeyRequired
          ? [{ reference, provider: disposition.apiKeyRequired }]
          : [];
      });
      await params.recordAudioApiKeyFailures(failures);
    }
    return result;
  } catch (err) {
    if (params.execution && isAbortError(err)) {
      throw err;
    }
    logVerbose(
      `media understanding failed, proceeding with raw content: ${formatErrorMessage(err)}`,
    );
    return undefined;
  }
}

export async function applyLinkUnderstandingIfNeeded(params: {
  onPreparedLinks?: (select: (edited: string) => string) => void;
  ctx: MsgContext;
  cfg: OpenClawConfig;
  signal?: AbortSignal;
}): Promise<boolean> {
  if (!hasLinkCandidate(params.ctx)) {
    return false;
  }
  try {
    const { applyLinkUnderstanding } = await linkUnderstandingApplyRuntimeLoader.load();
    await applyLinkUnderstanding(params);
    return true;
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    logVerbose(
      `link understanding failed, proceeding with raw content: ${formatErrorMessage(err)}`,
    );
    return false;
  }
}

export async function resolveReplyAgentScope(params: {
  cfg: OpenClawConfig;
  ctx: MsgContext;
  signal?: AbortSignal;
}) {
  const { cfg, ctx } = params;
  const targetSessionKey = resolveCommandTurnTargetSessionKey(ctx);
  if (
    readConversationBindingRouteFacts(ctx) &&
    ctx.InternalTurnSource === undefined &&
    !targetSessionKey
  ) {
    await assertPreparedConversationBindingRouteCurrent(ctx);
  }
  const agentSessionKey = targetSessionKey || ctx.SessionKey;
  const agentId = resolveSessionAgentId({
    sessionKey: agentSessionKey,
    config: cfg,
    fallbackAgentId: ctx.AgentId,
  });
  await waitForAgentInputAdmission(agentId, {
    cfg,
    sessionKey: agentSessionKey,
    signal: params.signal,
  });
  return { agentSessionKey, agentId };
}

export async function canReadReplyAttachmentPaths(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey?: string;
  runtimePolicySessionKey: string;
  sessionCtx: MsgContext;
  workspaceDir: string;
  stagedAttachmentCount: number;
  spawnedBy?: string;
  sessionEntry: SessionEntry;
  senderIsOwner: boolean;
  modelProvider: string;
  modelId: string;
  operatorProfileId?: string;
  toolsAllow?: ToolGrant;
}): Promise<boolean> {
  const {
    cfg,
    agentId,
    sessionKey,
    runtimePolicySessionKey: policySessionKey,
    sessionCtx,
    workspaceDir,
    stagedAttachmentCount,
    spawnedBy,
    senderIsOwner,
    modelProvider,
    modelId,
    operatorProfileId,
    toolsAllow,
  } = params;
  if (isExactToolGrant(toolsAllow) && !createExactToolMatcher(toolsAllow)("read")) {
    return false;
  }
  const sandboxed = (
    await resolveSandboxRuntimeStatusAsync({
      cfg,
      agentId,
      sessionKey,
      classificationSessionKey: policySessionKey,
      ...(policySessionKey === sessionKey ? { preparedSessionEntry: params.sessionEntry } : {}),
    })
  ).sandboxed;
  if (
    (sandboxed && stagedAttachmentCount > 0) ||
    (!sandboxed && resolveEffectiveToolFsRootExpansionAllowed({ cfg, agentId }))
  ) {
    const capabilityProfile = await prepareConversationCapabilityProfile({
      config: cfg,
      sessionKey: policySessionKey,
      runSessionKey: policySessionKey === sessionKey ? undefined : sessionKey,
      agentId,
      agentAccountId: sessionCtx.AccountId,
      messageProvider: resolveOriginMessageProvider({
        originatingChannel: sessionCtx.OriginatingChannel,
        provider: sessionCtx.Provider ?? sessionCtx.Surface,
      }),
      conversationToolPolicy: sessionCtx.ConversationToolPolicy,
      conversationId: sessionCtx.ChatId,
      chatType: sessionCtx.ChatType,
      messageThreadId: sessionCtx.MessageThreadId,
      memberRoleIds: sessionCtx.MemberRoleIds,
      operatorProfileId,
      groupId: resolveGroupSessionKey(sessionCtx)?.id,
      groupChannel:
        normalizeOptionalString(sessionCtx.GroupChannel) ??
        normalizeOptionalString(sessionCtx.GroupSubject),
      groupSpace: normalizeOptionalString(sessionCtx.GroupSpace),
      spawnedBy: normalizeOptionalString(spawnedBy),
      senderId: normalizeOptionalString(sessionCtx.SenderId),
      senderName: normalizeOptionalString(sessionCtx.SenderName),
      senderUsername: normalizeOptionalString(sessionCtx.SenderUsername),
      senderE164: normalizeOptionalString(sessionCtx.SenderE164),
      senderIsOwner,
      modelProvider,
      modelId,
      workspaceDir,
      runtimeToolAllowlist: toolGrantNames(toolsAllow),
      inheritRuntimeToolAllowlist: true,
      inputProvenance: sessionCtx.InputProvenance,
    });
    return (
      projectConversationToolNames({ capabilityProfile, toolNames: ["read"], warn: () => {} })
        .length === 1
    );
  }
  return false;
}
