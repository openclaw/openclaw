import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import {
  AgentSelectionRequiredError,
  listAgentIds,
  resolveDefaultAgentId,
  tryResolveLegacyCompatibilityAgentId,
} from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeAgentIdStrict } from "../../routing/session-key.js";
import { operatorRefusalText } from "../operator-refusal.js";
import { resolveOperatorRoleAgents } from "../operator-role-policy.js";
import type { GatewayClient, RespondFn } from "./types.js";

/** Refuses an agent outside the caller's role; every request that targets an agent asks here. */
export function refuseAgentOutsideRole(
  client: GatewayClient | null,
  cfg: OpenClawConfig,
  agentId: string,
  respond: RespondFn,
): boolean {
  if (resolveOperatorRoleAgents(client, cfg)?.includes(agentId) !== false) {
    return false;
  }
  const message = operatorRefusalText("agent-not-in-role", `use agent "${agentId}"`);
  respond(false, undefined, errorShape(ErrorCodes.FORBIDDEN, message));
  return true;
}

export function resolveConfiguredAgentIdOrRespondError(
  rawAgentId: string,
  cfg: OpenClawConfig,
  respond: RespondFn,
  client: GatewayClient | null,
): string | null {
  const normalized = normalizeAgentIdStrict(rawAgentId);
  if (normalized.ok && listAgentIds(cfg).includes(normalized.value)) {
    return refuseAgentOutsideRole(client, cfg, normalized.value, respond) ? null : normalized.value;
  }
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, `agent "${rawAgentId}" not found`),
  );
  return null;
}

export function resolveAgentIdOrRespondError(params: {
  rawAgentId: unknown;
  respond: RespondFn;
  cfg: OpenClawConfig;
}) {
  const knownAgents = listAgentIds(params.cfg);
  const requestedAgentId = normalizeOptionalString(params.rawAgentId) ?? "";
  let agentId: string;
  try {
    agentId =
      requestedAgentId ||
      tryResolveLegacyCompatibilityAgentId(params.cfg) ||
      resolveDefaultAgentId(params.cfg, {
        surface: "this Gateway request",
        hint: "Set agentId to one of the configured agents.",
      });
  } catch (error) {
    if (!(error instanceof AgentSelectionRequiredError)) {
      throw error;
    }
    params.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
    return null;
  }
  if (requestedAgentId && !knownAgents.includes(agentId)) {
    params.respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, `unknown agent id "${requestedAgentId}"`),
    );
    return null;
  }
  return { cfg: params.cfg, agentId };
}
