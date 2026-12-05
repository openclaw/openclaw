import crypto from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { GatewayRequestHandlerOptions, OpenClawPluginApi } from "../api.js";
import type { CallRecord, CallSessionCreation } from "./types.js";

type AgentRuntime = OpenClawPluginApi["runtime"]["agent"];

/**
 * Decided once when a call is placed: the Gateway caller's role requirement, else the placing
 * session's row. A requester key is only read for a stamp, so it can add a requirement, never clear one.
 */
export async function resolveCallSessionCreation(params: {
  cfg: OpenClawConfig;
  agentRuntime: AgentRuntime;
  agentId: string;
  client?: GatewayRequestHandlerOptions["client"];
  requesterSessionKey?: string;
}): Promise<CallSessionCreation | undefined> {
  if (params.client) {
    const { resolveSandboxedSessionCreation } =
      await import("openclaw/plugin-sdk/gateway-session-creation");
    const operator = resolveSandboxedSessionCreation(params.client, params.cfg);
    if (operator?.sandbox === "required") {
      return { actor: operator.actor, sandbox: "required" };
    }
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

/** The requirement frozen on the call record (and its callbacks) when the call was placed. */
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

/**
 * Sandbox policy reads the turn session's own row, and the stamp is creation-only. Before a
 * required call's turn: create a missing row stamped, refuse a row created without the stamp and
 * keys such as "global" that are not agent sessions.
 */
export async function ensureRequiredCallSession(params: {
  agentRuntime: AgentRuntime;
  agentId: string;
  storePath: string;
  sessionKey: string;
  creation: CallSessionCreation;
  /** False when the turn's own runner creates a missing row with the same requirement. */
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
