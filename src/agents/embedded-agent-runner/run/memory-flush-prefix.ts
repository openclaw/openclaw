import { readRunOperatorAuthority } from "../../admitted-run-context.js";
import { MODEL_WITHOUT_TOOLS_SURFACE, supportsModelTools } from "../../model-tool-support.js";
import { sessionManagerReadTranscriptBranch } from "../../sessions/session-manager-view-types.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "../../tool-search-protocol.js";
import { resolveAgentToolSurfacePlan } from "../../tool-surface-model-plan.js";
import { log } from "../logger.js";
import { resolvePromptHistoryId } from "../session-prompt-history-id.js";
import { matchesSystemPromptModel, parseSystemPromptRouteKey } from "../session-prompt-state.js";
import {
  describeToolPolicyDifference,
  readToolCheckpointSource,
} from "../session-tool-checkpoint.js";
import { selectSessionToolPolicyDigest } from "./participation-tool-series.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export function prepareMemoryFlushPrefix(attempt: EmbeddedRunAttemptParams, agentId: string) {
  const manager = attempt.sessionManager;
  if (
    !manager ||
    attempt.sessionPersistence !== "detached" ||
    (attempt.compactionForbidden && !attempt.reuseChatPrompt)
  ) {
    return undefined;
  }
  const entries = manager[sessionManagerReadTranscriptBranch]();
  const { pin } = readToolCheckpointSource(entries);
  const route = parseSystemPromptRouteKey(pin?.routeKey);
  // A detached flush reuses the saved surface, even if a fresh turn would select Code Mode.
  const surface = typeof route?.surface === "string" ? route.surface.split(":", 1)[0] : undefined;
  const codeModeSurface = surface === "code-mode";
  const refuse = (reason: string) => {
    log.info(
      `[prompt-cache] memory notes cannot reuse the saved prompt: reason=${reason} sessionId=${attempt.sessionId}`,
    );
    return undefined;
  };
  if (!pin || typeof pin.prefix !== "string" || !route) {
    return refuse("no-saved-prompt");
  }
  if (surface === MODEL_WITHOUT_TOOLS_SURFACE || !supportsModelTools(attempt.model)) {
    return refuse("model-without-tools");
  }
  if (!matchesSystemPromptModel(route, attempt)) {
    return refuse("model");
  }
  if (
    route.harness !== (attempt.agentHarnessRuntimeOverride ?? attempt.agentHarnessId ?? "openclaw")
  ) {
    return refuse("harness");
  }
  if (route.personalProfile !== (attempt.sessionUserProfileId ?? null)) {
    return refuse("profile");
  }
  const historyId = resolvePromptHistoryId({
    state: {},
    entries,
    historyBoundaryCount: manager.getBoundaryCount(),
  });
  if (pin.historyId !== historyId) {
    return refuse("history");
  }
  const toolPolicy = selectSessionToolPolicyDigest(
    attempt,
    agentId,
    readRunOperatorAuthority(attempt)?.participationCeiling,
    (candidate) => candidate === pin.toolPolicy,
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
  );
  if (pin.toolPolicy !== toolPolicy) {
    return refuse(
      `tool-rules settings=${describeToolPolicyDifference(pin.toolPolicy, toolPolicy)}`,
    );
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
