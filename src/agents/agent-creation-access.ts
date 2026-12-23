import type { AgentsCreateParams } from "@openclaw/gateway-protocol";
import { omitUndefinedFields } from "@openclaw/normalization-core/record-coerce";
import type { AgentConfig } from "../config/types.agents.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readAgentConfigEntry } from "./agent-scope-config.js";

export class AgentCreationAccessError extends Error {}

export function creationAccess(
  cfg: OpenClawConfig | undefined,
  preset: AgentsCreateParams["accessPreset"],
): Pick<AgentConfig, "tools" | "sandbox" | "newSessionPermissionMode"> | undefined {
  if (preset === undefined) {
    return undefined;
  }
  if (preset === "restricted") {
    return {
      tools: { profile: "minimal", alsoAllow: [], deny: ["read"], exec: { mode: "deny" } },
      newSessionPermissionMode: "read-only",
    };
  }
  const main = cfg && readAgentConfigEntry(cfg, "main");
  if (!main) {
    throw new AgentCreationAccessError(
      "Cannot inherit agents.entries.main; create restricted and configure explicitly.",
    );
  }
  const { tools, sandbox, newSessionPermissionMode } = main;
  return structuredClone(omitUndefinedFields({ tools, sandbox, newSessionPermissionMode }));
}
