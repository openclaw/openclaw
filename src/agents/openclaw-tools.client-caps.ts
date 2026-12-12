import type { OpenClawConfig } from "../config/types.openclaw.js";
import { gateAgentToolExecution } from "./agent-tool-availability.js";
import { resolveSessionCapabilityEntry } from "./subagents/spawn/subagent-capabilities.js";
import {
  withPreparedSessionCapabilityRead,
  type PreparedSessionCapabilityEntry,
  type SessionCapabilityStore,
} from "./subagents/spawn/subagent-session-store.js";
import type { AnyAgentTool } from "./tools/common.js";

/** Read the same session-owned fact for coding and standalone tool assembly. */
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
  // A recorded empty catalog is text-only. An empty turn supplies no listing evidence.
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

/** The refusal of a client-capability tool on a turn without a capable requesting client. */
export function formatClientCapabilityRefusal(toolName: string, caps: readonly string[]): string {
  return `${toolName} requires a connected requesting client with ${caps.join(", ")}; ask again from the open Control UI.`;
}

/**
 * A session that lists one tool set lists client-capability tools on every turn.
 * A run without one (an isolated cron run or a sessionless call) narrows them to
 * `narrowListingClientCaps`. Current-turn capabilities gate execution; attached-client
 * tools also check their live recipient at the point of effect.
 */
export function gateToolsByClientCaps(
  tools: AnyAgentTool[],
  executionClientCaps: string[] | undefined,
  narrowListingClientCaps?: string[],
): AnyAgentTool[] {
  const listed = narrowListingClientCaps && new Set(narrowListingClientCaps);
  const current = new Set(executionClientCaps ?? []);
  return tools
    .filter((tool) => !listed || !tool.requiredClientCaps?.some((cap) => !listed.has(cap)))
    .map((tool) =>
      tool.requiredClientCaps?.some((cap) => !current.has(cap))
        ? gateAgentToolExecution(
            tool,
            formatClientCapabilityRefusal(tool.name, tool.requiredClientCaps),
          )
        : tool,
    );
}
