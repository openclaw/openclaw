import crypto from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  captureVoiceConsultRequesterV1,
  resolveSandboxedSessionCreation,
  type VoiceConsultRequester,
} from "openclaw/plugin-sdk/realtime-voice";
import { isIncognitoSessionKey, parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawPluginApi } from "../api.js";
import { VoiceCallCommandInputError } from "./command-service.js";
import { resolveVoiceCallSessionKey, type VoiceCallConfig } from "./config.js";
import { resolveVoiceResponseModel } from "./response-model.js";
import type { CallRecord, CallSessionCreation, OutboundCallOptions } from "./types.js";

type AgentRuntime = OpenClawPluginApi["runtime"]["agent"];

export async function requireRequesterConsult(
  params: Pick<OutboundCallOptions, "mode" | "agentId" | "placingCallId"> & {
    config: VoiceCallConfig;
    cfg: OpenClawConfig;
    agentRuntime: AgentRuntime;
    sessionKey?: string;
    sessionId?: string;
  },
): Promise<NonNullable<OutboundCallOptions["requesterConsult"]>> {
  const { config, cfg, agentId, sessionKey, sessionId, agentRuntime } = params;
  if (config.callbacks.enabled) {
    throw new VoiceCallCommandInputError(
      "Requester consults require callbacks.enabled to be false.",
    );
  }
  const { realtime, outbound } = config;
  if (
    !realtime.allowRequesterConsult ||
    !realtime.enabled ||
    realtime.toolPolicy === "none" ||
    (params.mode ?? outbound.defaultMode) !== "conversation" ||
    params.placingCallId
  ) {
    throw new VoiceCallCommandInputError(
      "Requester consults require an enabled realtime conversation and allowRequesterConsult.",
    );
  }
  if (
    !sessionId ||
    !sessionKey ||
    !agentId ||
    parseAgentSessionKey(sessionKey)?.agentId !== agentId ||
    isIncognitoSessionKey(sessionKey) ||
    resolveVoiceCallSessionKey({
      config: { ...config, agentId },
      callId: "",
      explicitSessionKey: sessionKey,
      coreSession: cfg.session,
    }) !== sessionKey
  ) {
    throw new VoiceCallCommandInputError(
      "Requester consult requires the current agent's existing session.",
    );
  }
  return captureVoiceConsultRequesterV1({
    responseModel: config.responseModel
      ? resolveVoiceResponseModel({ cfg, agentId, voiceConfig: config, agentRuntime })
      : undefined,
    agentId,
    sessionKey,
    sessionId,
    storePath: agentRuntime.session.resolveStorePath(cfg.session?.store, { agentId }),
  });
}

export const requesterConsults = new WeakMap<CallRecord, VoiceConsultRequester>();

export async function resolveCallSessionCreation(params: {
  cfg: OpenClawConfig;
  agentRuntime: AgentRuntime;
  agentId: string;
  client?: Parameters<typeof resolveSandboxedSessionCreation>[0];
  requesterSessionKey?: string;
}): Promise<CallSessionCreation | undefined> {
  const operator = params.client
    ? await resolveSandboxedSessionCreation(params.client, params.cfg)
    : undefined;
  if (operator?.sandbox === "required") {
    return { actor: operator.actor, sandbox: "required" };
  }
  const sessionKey = params.requesterSessionKey;
  if (!sessionKey) {
    return undefined;
  }
  const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? params.agentId;
  const requester = await params.agentRuntime.session.getSessionEntryAsync({
    agentId,
    storePath: params.agentRuntime.session.resolveStorePath(params.cfg.session?.store, { agentId }),
    sessionKey,
    readConsistency: "latest",
  });
  return requester?.sandbox === "required"
    ? { actor: requester.createdActor, sandbox: "required" }
    : undefined;
}

export function readCallSessionCreation(
  call: Pick<CallRecord, "metadata">,
): CallSessionCreation | undefined {
  const creation = call.metadata?.sessionCreation;
  if (!isRecord(creation) || creation.sandbox !== "required") {
    return undefined;
  }
  if (!isRecord(creation.actor)) {
    return { sandbox: "required" };
  }
  // SAFETY: only resolveCallSessionCreation writes this field, from a session row or the Gateway owner.
  const actor = creation.actor as CallSessionCreation["actor"];
  return { actor, sandbox: "required" };
}

export async function ensureRequiredCallSession(params: {
  agentRuntime: AgentRuntime;
  agentId: string;
  storePath: string;
  sessionKey: string;
  creation: CallSessionCreation;
  createMissing: boolean;
}): Promise<void> {
  const { agentRuntime, creation, createMissing, ...scope } = params;
  if (!parseAgentSessionKey(scope.sessionKey)) {
    throw new Error(
      `This call requires a sandboxed session; "${scope.sessionKey}" is not an agent session.`,
    );
  }
  const existing = await agentRuntime.session.getSessionEntryAsync({
    ...scope,
    readConsistency: "latest",
  });
  if (!existing?.sessionId && !createMissing) {
    return;
  }
  const now = Date.now();
  const entry = existing?.sessionId
    ? existing
    : await agentRuntime.session.prepareSessionEntryPatch({
        ...scope,
        fallbackEntry: {
          createdVia: "talk",
          ...(creation.actor ? { createdActor: creation.actor } : {}),
          createdAt: now,
          sandbox: "required",
          sessionId: crypto.randomUUID(),
          updatedAt: now,
        },
        prepare: () => ({ updatedAt: now }),
      });
  if (entry?.sandbox !== "required") {
    throw new Error(
      `This call requires a sandboxed session; "${scope.sessionKey}" was created without one.`,
    );
  }
}
