import { readRunOperatorAuthority } from "../../admitted-run-context.js";
import { sessionManagerReadTranscriptBranch } from "../../sessions/session-manager-view-types.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "../../tool-search-protocol.js";
import { resolvePromptHistoryId } from "../session-prompt-history-id.js";
import { parseSystemPromptRouteKey } from "../session-prompt-state.js";
import {
  readToolSurfaceCheckpoint,
  resolveSessionToolPolicyDigest,
} from "../session-tool-checkpoint.js";
import { participationSplitsToolSeries } from "./participation-tool-series.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

/** Use declarations from the admitted source branch, never its executors. Recovery needs the smaller request. */
export function prepareMemoryFlushPrefix(attempt: EmbeddedRunAttemptParams, agentId: string) {
  const manager = attempt.sessionManager;
  if (!manager || attempt.sessionPersistence !== "detached" || attempt.compactionForbidden) {
    return undefined;
  }
  const entries = manager[sessionManagerReadTranscriptBranch]();
  const pin = readToolSurfaceCheckpoint(entries);
  const route = parseSystemPromptRouteKey(pin?.routeKey);
  if (
    !pin ||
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
      resolveSessionToolPolicyDigest(
        attempt.config,
        agentId,
        attempt.toolBindings,
        participationSplitsToolSeries(
          {
            ...attempt,
            participationCeiling: readRunOperatorAuthority(attempt)?.participationCeiling,
          },
          agentId,
        ),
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
    : typeof route.surface === "string" && route.surface.startsWith("code-mode")
      ? ("code-mode" as const)
      : plan !== undefined && [...TOOL_SEARCH_CONTROL_TOOL_NAMES].every((name) => listed.has(name))
        ? ("tool-search" as const)
        : undefined;
  const target = attempt.memoryFlushWritePath;
  const instructions = [attempt.extraSystemPrompt, attempt.prompt].filter(Boolean).join("\n\n");
  return {
    memoryFlushPin: { prefix: pin.prefix, tools: pin.tools, dispatcher },
    // A custom plan can rely on the old writer's description to name the destination.
    prompt:
      target && !instructions.includes(target)
        ? `${instructions}\n\nAppend to ${target}.`
        : instructions,
    extraSystemPrompt: undefined,
    toolExecutionAllow: names,
  };
}
