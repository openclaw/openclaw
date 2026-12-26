import type { OpenClawConfig } from "../config/types.openclaw.js";
import { gateAgentToolExecution } from "./agent-tool-availability.js";
import { resolveSessionCapabilityEntry } from "./subagents/spawn/subagent-capabilities.js";
import {
  withPreparedSessionCapabilityRead,
  type PreparedSessionCapabilityEntry,
  type SessionCapabilityStore,
} from "./subagents/spawn/subagent-session-store.js";
import type { AnyAgentTool } from "./tools/common.js";

export function resolveSessionToolListingClientCaps(params: {
  config?: OpenClawConfig;
  sessionKey?: string;
  runSessionKey?: string;
  agentSessionKey?: string;
  clientCaps?: string[];
  preparedSessionEntry?: PreparedSessionCapabilityEntry;
  preparedSessionCapabilityStore?: SessionCapabilityStore;
}): string[] | undefined {
  const sessionKey = params.runSessionKey ?? params.sessionKey ?? params.agentSessionKey;
  const entry = sessionKey
    ? params.preparedSessionEntry?.sessionKey === sessionKey
      ? params.preparedSessionEntry.entry
      : resolveSessionCapabilityEntry({
          sessionKey,
          cfg: params.config,
          store: params.preparedSessionCapabilityStore,
        })
    : undefined;
  return entry?.clientCapabilities ?? (params.clientCaps?.length ? params.clientCaps : undefined);
}

export async function prepareSessionToolListingClientCaps(
  params: Parameters<typeof resolveSessionToolListingClientCaps>[0] & {
    listingClientCaps?: string[];
  },
) {
  return (
    params.listingClientCaps ??
    (await withPreparedSessionCapabilityRead(() => resolveSessionToolListingClientCaps(params)))
  );
}

export function formatClientCapabilityRefusal(toolName: string, caps: readonly string[]): string {
  return `${toolName} requires a connected requesting client with ${caps.join(", ")}; ask again from the open Control UI.`;
}

export function gateToolsByClientCaps(
  tools: AnyAgentTool[],
  executionClientCaps: string[] | undefined,
  narrowListingClientCaps?: string[],
  withheldToolNames?: Set<string>,
): AnyAgentTool[] {
  const listed = narrowListingClientCaps && new Set(narrowListingClientCaps);
  const current = new Set(executionClientCaps ?? []);
  return tools
    .filter((tool) => {
      if (!listed || !tool.requiredClientCaps?.some((cap) => !listed.has(cap))) {
        return true;
      }
      withheldToolNames?.add(tool.name);
      return false;
    })
    .map((tool) =>
      tool.requiredClientCaps?.some((cap) => !current.has(cap))
        ? gateAgentToolExecution(
            tool,
            formatClientCapabilityRefusal(tool.name, tool.requiredClientCaps),
          )
        : tool,
    );
}
