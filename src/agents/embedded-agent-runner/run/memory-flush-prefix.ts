import { readRunOperatorAuthority } from "../../admitted-run-context.js";
import { MODEL_WITHOUT_TOOLS_SURFACE, supportsModelTools } from "../../model-tool-support.js";
import { sessionManagerReadTranscriptBranch } from "../../sessions/session-manager-view-types.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "../../tool-search-protocol.js";
import { resolveAgentToolSurfacePlan } from "../../tool-surface-model-plan.js";
import { resolvePromptHistoryId } from "../session-prompt-history-id.js";
import { parseSystemPromptRouteKey } from "../session-prompt-state.js";
import { readToolSurfaceCheckpoint } from "../session-tool-checkpoint.js";
import { selectSessionToolPolicyDigest } from "./participation-tool-series.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export function prepareMemoryFlushPrefix(attempt: EmbeddedRunAttemptParams, agentId: string) {
  const manager = attempt.sessionManager;
  if (!manager || attempt.sessionPersistence !== "detached" || attempt.compactionForbidden) {
    return undefined;
  }
  const entries = manager[sessionManagerReadTranscriptBranch]();
  const pin = readToolSurfaceCheckpoint(entries);
  const route = parseSystemPromptRouteKey(pin?.routeKey);
  // A detached flush reuses the saved surface, even if a fresh turn would select Code Mode.
  const surface = typeof route?.surface === "string" ? route.surface.split(":", 1)[0] : undefined;
  const codeModeSurface = surface === "code-mode";
  if (
    !pin ||
    surface === MODEL_WITHOUT_TOOLS_SURFACE ||
    !supportsModelTools(attempt.model) ||
    typeof pin.prefix !== "string" ||
    !route ||
    route.provider !== attempt.provider ||
    route.model !== attempt.modelId ||
    route.api !== attempt.model.api ||
    route.baseUrl !== (attempt.model.baseUrl ?? null) ||
    route.harness !==
      (attempt.agentHarnessRuntimeOverride ?? attempt.agentHarnessId ?? "openclaw") ||
    route.personalProfile !== (attempt.sessionUserProfileId ?? null) ||
    pin.historyId !==
      resolvePromptHistoryId({
        state: {},
        entries,
        historyBoundaryCount: manager.getBoundaryCount(),
      }) ||
    pin.toolPolicy !==
      selectSessionToolPolicyDigest(
        attempt,
        agentId,
        readRunOperatorAuthority(attempt)?.participationCeiling,
        (toolPolicy) => toolPolicy === pin.toolPolicy,
        surface === "tools" || surface === "directory"
          ? resolveAgentToolSurfacePlan({
              config: attempt.config,
              runtimePlan: attempt.runtimePlan,
              model: attempt.model,
              modelId: attempt.modelId,
              modelProvider: attempt.provider,
              agentId,
              sessionKey: attempt.sandboxSessionKey ?? attempt.sessionKey,
              trigger: "memory",
              memoryFlushDispatcher: "tool-search",
              toolsEnabled: true,
              forceDirectMessageTool: false,
              isRawModelRun: false,
            })
          : { codeModeControlsEnabled: codeModeSurface },
      )
  ) {
    return undefined;
  }
  const plan = attempt.memoryFlushTools;
  const names = plan
    ? ["read", ...plan.persistenceToolNames, ...(plan.lookupToolNames ?? [])]
    : ["read", "write"];
  const listed = new Set(pin.tools.map((t) => t.name));
  const dispatcher = !names.some((name) => !listed.has(name))
    ? undefined
    : codeModeSurface
      ? ("code-mode" as const)
      : plan !== undefined && [...TOOL_SEARCH_CONTROL_TOOL_NAMES].every((name) => listed.has(name))
        ? ("tool-search" as const)
        : undefined;
  const target = attempt.memoryFlushWritePath;
  const instructions = [attempt.extraSystemPrompt, attempt.prompt].filter(Boolean).join("\n\n");
  return {
    memoryFlushPin: {
      prefix: pin.prefix,
      tools: pin.tools,
      unresolvedToolNames: pin.unresolvedToolNames,
      reservedNodeNames: pin.reservedNodeNames,
      dispatcher,
    },
    prompt:
      target && !instructions.includes(target)
        ? `${instructions}\n\nAppend to ${target}.`
        : instructions,
    extraSystemPrompt: undefined,
    toolExecutionAllow: names,
  };
}
