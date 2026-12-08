import type { ObservedToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import { getRunTurnTaintOwner } from "../embedded-agent-runner/run/turn-taint-state.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { normalizeCliToolName } from "./tool-policy.js";
import type { PreparedCliRunContext } from "./types.js";

const NATIVE_NETWORK_CAPABILITIES = new Set(["web_search", "web_fetch"]);
const NATIVE_NETWORK_TOOL_NAMES = new Set([
  "websearch",
  "web_search",
  "webfetch",
  "web_fetch",
  "google_web_search",
]);

export function resolveCliToolResultContentSource(
  context: PreparedCliRunContext,
  eventName: string,
  tracked: boolean,
  loopbackSource: ObservedToolResultContentSource | undefined,
): ObservedToolResultContentSource | undefined {
  const strippedName = stripOpenClawMcpToolPrefix(eventName);
  if (tracked) {
    const prepared = context.resultContentSourceByToolName?.get(strippedName) ?? loopbackSource;
    if (prepared) {
      return prepared;
    }
  }
  if (strippedName !== eventName) {
    return undefined;
  }
  const capabilities = context.backendResolved.projectNativeToolAuthority?.([strippedName]);
  if (capabilities?.some((capability) => NATIVE_NETWORK_CAPABILITIES.has(capability))) {
    return "network";
  }
  return NATIVE_NETWORK_TOOL_NAMES.has(strippedName.trim().toLowerCase()) ? "network" : undefined;
}

/** Marks the run's turn as tainted once a network result reached the model, unless the run is isolated or aborted. */
export function observeCliNetworkResult(
  runParams: PreparedCliRunContext["params"],
  toolName: string,
): void {
  if (runParams.isolatedCompletion || runParams.abortSignal?.aborted) {
    return;
  }
  getRunTurnTaintOwner(runParams.admittedRunContext?.operationalRunInstance)?.observe({
    toolName: normalizeCliToolName(toolName),
    resultContentSource: "network",
  });
}
