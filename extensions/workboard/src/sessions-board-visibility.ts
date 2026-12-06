import type { WorkboardSessionFacts } from "@openclaw/workboard-contract";
import { resolveSessionAgentIdStrict } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { buildAgentMainSessionKey, parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import {
  createAgentToAgentPolicy,
  createSessionVisibilityGuard,
  resolveEffectiveSessionToolsVisibility,
  resolveSandboxSessionToolsVisibility,
} from "openclaw/plugin-sdk/session-visibility";

/** Message previews follow the existing session-history policy for this invocation. */
export async function resolveSessionsBoardToolReader(
  context: OpenClawPluginToolContext,
): Promise<(row: WorkboardSessionFacts) => boolean> {
  const config = context.getRuntimeConfig?.() ?? context.runtimeConfig ?? context.config;
  const requesterSessionKey = context.sessionKey?.trim();
  if (!config || !requesterSessionKey) {
    return () => false;
  }
  const requesterAgentId = resolveSessionAgentIdStrict({
    config,
    sessionKey: requesterSessionKey,
    agentId: context.agentId,
  });
  const sandboxed = context.sandboxed === true;
  const guard = await createSessionVisibilityGuard({
    action: "history",
    defaultAgentId: requesterAgentId,
    requesterSessionKey,
    requesterAgentId,
    mainSessionKey:
      sandboxed && resolveSandboxSessionToolsVisibility(config) !== "all"
        ? undefined
        : config.session?.scope === "global"
          ? "global"
          : buildAgentMainSessionKey({
              agentId: requesterAgentId,
              mainKey: config.session?.mainKey,
            }),
    visibility: resolveEffectiveSessionToolsVisibility({ cfg: config, sandboxed }),
    a2aPolicy: createAgentToAgentPolicy(config),
  });
  return (row) => {
    // Bare keys are local to their physical agent store.
    const key =
      row.agentId !== requesterAgentId && !parseAgentSessionKey(row.key)
        ? `agent:${row.agentId}:${row.key}`
        : row.key;
    const access = guard.check(key);
    return (
      access.allowed && (!access.expectedSessionId || access.expectedSessionId === row.sessionId)
    );
  };
}
