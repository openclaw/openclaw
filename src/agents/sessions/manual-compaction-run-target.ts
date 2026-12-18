import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSessionDispatchKind } from "../../sessions/session-key-utils.js";
import { resolveAgentRunCwd } from "../agent-scope-config.js";
import { isOwnedSessionSandboxed } from "../sandbox/runtime-status.js";
import { resolveManualCompactionCliTarget } from "../session-runtime-compat.js";

export function resolveManualCompactionRunTarget(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry: SessionEntry;
  provider?: string;
}) {
  const { agentHarnessId, cliSessionBinding, cliSessionId } =
    resolveManualCompactionCliTarget(params);
  let cwd = normalizeOptionalString(params.entry.spawnedCwd);
  if (
    !cwd &&
    cliSessionId &&
    params.entry.execHost !== "node" &&
    resolveSessionDispatchKind(params.sessionKey, params.entry) === "agent" &&
    !isOwnedSessionSandboxed({ ...params, preparedSessionEntry: params.entry })
  ) {
    cwd = resolveAgentRunCwd(params.cfg, params.agentId);
  }
  return { agentHarnessId, cliSessionBinding, cliSessionId, cwd };
}
