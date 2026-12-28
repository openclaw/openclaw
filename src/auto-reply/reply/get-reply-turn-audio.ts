import fs from "node:fs/promises";
import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { resolveSessionAuthProfilePreference } from "../../agents/auth-profiles/selection-preference.js";
import { isEmbeddedAgentRunHandleActive } from "../../agents/embedded-agent-runner/runs.js";
import { resolveAgentHarnessPolicy } from "../../agents/harness/policy.js";
import { captureConfiguredRecordingDestination } from "../../agents/model-input.js";
import { resolveModelRefFromString, type ModelAliasIndex } from "../../agents/model-selection.js";
import { resolveAgentModelFallbackValues } from "../../config/model-input.js";
import { resolveSessionAuthProfileOverrideSource } from "../../config/sessions/auth-profile-override-provenance.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { deferTurnTranscription, selectTurnAudio } from "../../media-understanding/turn-audio.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import {
  getSessionControllerEntryForOperation,
  getSessionControllerOperation,
} from "../../sessions/session-controller.state.js";
import { resolveTranscriptMediaPath } from "../../sessions/user-turn-transcript.message.js";
import type { MsgContext } from "../templating.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";

/**
 * Whether to skip automatic transcription because the reply model receives only the originals.
 * This runs before the reply route is final, so any doubt keeps transcription.
 */
export async function deferTranscriptionForOriginalAudio(params: {
  cfg: OpenClawConfig;
  ctx: MsgContext;
  agentId: string;
  agentDir: string;
  sessionKey: string | undefined;
  sessionEntry: SessionEntry | undefined;
  provider: string;
  model: string | undefined;
  /** The account a turn model override names. */
  turnProfileId?: string;
  defaultProvider: string;
  aliasIndex: ModelAliasIndex;
  opts: InternalGetReplyOptions | undefined;
}): Promise<boolean> {
  const { cfg, ctx, agentId, sessionKey, sessionEntry, provider, model, opts } = params;
  if (
    !model ||
    !sessionKey ||
    opts?.scheduledAutomation ||
    opts?.internalEventExecution ||
    opts?.suppressNextUserMessagePersistence ||
    (ctx.InputProvenance && ctx.InputProvenance.kind !== "external_user") ||
    // A channel already transcribed; that turn keeps its transcript.
    ctx.Transcript?.trim() ||
    ctx.media?.some((fact) => fact.transcribed) ||
    // Overrides and commands can still move the turn to another model.
    sessionEntry?.providerOverride ||
    sessionEntry?.modelOverride ||
    sessionEntry?.agentRuntimeOverride ||
    cfg.channels?.modelByChannel ||
    getGlobalHookRunner()?.hasHooks("before_model_resolve") ||
    /(^|\s)\//.test(ctx.CommandBody ?? ctx.RawBody ?? "")
  ) {
    return false;
  }
  const permitted = selectTurnAudio({ cfg, ctx, provider, model });
  if (permitted?.mode !== "original" || !permitted.complete) {
    return false;
  }
  // Background maintenance owns the controller but cannot accept a steered reply.
  const running = getSessionControllerOperation(sessionKey);
  if (
    (running &&
      running !== opts?.replyOperation &&
      getSessionControllerEntryForOperation(running).attachment?.projectSessionActive !== false) ||
    (sessionEntry?.sessionId && isEmbeddedAgentRunHandleActive(sessionEntry.sessionId))
  ) {
    return false;
  }
  // Other runtimes cannot transcribe late, so every model this turn can reach must be built in.
  const fallbacks = [
    ...resolveAgentModelFallbackValues(cfg.agents?.defaults?.model),
    ...resolveAgentModelFallbackValues(cfg.agents?.entries?.[agentId]?.model),
  ].map(
    (raw) =>
      resolveModelRefFromString({
        cfg,
        agentId,
        raw,
        defaultProvider: params.defaultProvider,
        aliasIndex: params.aliasIndex,
      })?.ref,
  );
  const builtIn = [{ provider, model }, ...fallbacks].every(
    (ref) =>
      ref &&
      resolveAgentHarnessPolicy({
        provider: ref.provider,
        modelId: ref.model,
        config: cfg,
        agentId,
        sessionKey,
      }).runtime === "openclaw",
  );
  if (!builtIn) {
    return false;
  }
  let bytes = 0;
  for (const clip of permitted.clips) {
    const file = clip.path && resolveTranscriptMediaPath(clip.path, clip.workspaceDir);
    const stat = file ? await fs.stat(file).catch(() => undefined) : undefined;
    if (!stat?.isFile()) {
      return false;
    }
    bytes += stat.size;
  }
  if (bytes > MAX_AUDIO_BYTES) {
    return false;
  }
  // Skip only for a recipient the grant can bind; otherwise the words are needed before commands.
  // This only names the account run admission will pick; nothing is rotated, stored, or refreshed.
  const account = resolveSessionAuthProfilePreference({
    cfg,
    agentId,
    provider,
    modelId: model,
    configuredProfileId: params.turnProfileId,
    sessionProfileId: sessionEntry?.authProfileOverride,
    sessionProfileSource: resolveSessionAuthProfileOverrideSource(sessionEntry),
  });
  const destination = await captureConfiguredRecordingDestination({
    config: cfg,
    agentId,
    agentDir: params.agentDir,
    provider,
    model,
    profileId: account?.profileId,
  }).catch(() => undefined);
  if (!destination) {
    return false;
  }
  deferTurnTranscription(ctx, { provider, model });
  return true;
}
