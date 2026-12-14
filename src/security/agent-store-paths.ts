import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  listAgentIds,
  readAgentConfigEntry,
  resolveEffectiveAgentDir,
} from "../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../routing/session-key.js";
import { isPathInsideWithRealpath } from "./scan-paths.js";

export function listAgentStorePaths(params: {
  cfg: OpenClawConfig;
  stateDir: string;
  env: NodeJS.ProcessEnv;
}) {
  const ids = new Set([LEGACY_IMPLICIT_AGENT_ID, ...listAgentIds(params.cfg)]);
  const realpaths = new Map<string, string>();
  return Array.from(ids, (id) => {
    const agentRoot = path.join(params.stateDir, "agents", id);
    const defaultDir = path.join(agentRoot, "agent");
    const stores: { agentDir: string; externalStore?: string }[] = [];
    if (normalizeOptionalString(readAgentConfigEntry(params.cfg, id)?.agentDir)) {
      const agentDir = resolveEffectiveAgentDir(params.cfg, id, params);
      const externalStore = isPathInsideWithRealpath(params.stateDir, agentDir, {
        cache: realpaths,
        requireRealpath: false,
      })
        ? undefined
        : path.resolve(agentDir);
      stores.push({ agentDir, externalStore });
    }
    if (stores[0]?.agentDir !== defaultDir) {
      stores.push({ agentDir: defaultDir });
    }
    return { agentRoot, stores };
  });
}
