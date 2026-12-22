import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  LEGACY_IMPLICIT_AGENT_ID,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { hasAgentRosterProperty } from "../agent-scope-config.js";
import type { RunCliAgentParams } from "./types.js";

export function resolveCliWorkspaceInput(params: RunCliAgentParams, runConfig: OpenClawConfig) {
  const sessionOwner = normalizeAgentId(
    parseAgentSessionKey(params.sessionKey)?.agentId ||
      params.agentId?.trim() ||
      LEGACY_IMPLICIT_AGENT_ID,
  );
  // Direct CLI-runner callers predate roster-aware ownership. Adapt that SDK
  // input only for strict workspace admission; keep the original config object
  // for backend hooks, sandboxing, and context-engine identity contracts.
  const workspaceConfig = hasAgentRosterProperty(runConfig)
    ? runConfig
    : ({
        ...runConfig,
        agents: {
          ...runConfig.agents,
          entries: { [sessionOwner]: {} },
        },
      } satisfies OpenClawConfig);
  return { sessionOwner, workspaceConfig };
}
