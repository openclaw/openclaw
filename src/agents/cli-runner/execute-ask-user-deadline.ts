import { isDeepStrictEqual } from "node:util";
import type { ObservedToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import type * as Loopback from "../../gateway/mcp-http.loopback-runtime.js";
import { readMcpConnectAction, type McpConnectAction } from "../mcp-connect-action.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { readToolResultDetails } from "../tool-result-error.js";
import { resolveQuestionTimeoutMs } from "../tools/ask-user-tool-normalization.js";

type McpTerminalOutcome = Loopback.McpLoopbackToolCallTerminalOutcome;
export type CliToolTerminalOutcome = (McpTerminalOutcome | { outcome: "completed" }) & {
  resultContentSource?: ObservedToolResultContentSource;
  /** The host refused the call before any network request, so it returned no network content. */
  trustedPreflightFailure?: boolean;
};
export type CliLoopbackCall = {
  admitted: Loopback.McpLoopbackToolCallStart;
  current: Loopback.McpLoopbackToolCallStart;
  boundToolCallId?: string;
  outcome?: CliToolTerminalOutcome;
  browserTab?: unknown;
  mcpConnect?: McpConnectAction;
  ambiguous: boolean;
  ambiguityGroup?: CliLoopbackAmbiguityGroup;
};
export type CliLoopbackAmbiguityGroup = Set<CliLoopbackCall>;
export type ActiveCliTool = Loopback.McpLoopbackToolCallStart & {
  loopbackCall?: CliLoopbackCall;
  loopbackAmbiguous: boolean;
  ambiguityGroup?: CliLoopbackAmbiguityGroup;
};

/** Whether a CLI tool call is the same call as a loopback capture. */
export function matchesCliLoopbackCall(
  toolName: string,
  toolArgs: Record<string, unknown>,
  call: Loopback.McpLoopbackToolCallStart,
): boolean {
  return (
    stripOpenClawMcpToolPrefix(toolName) === call.toolName && isDeepStrictEqual(toolArgs, call.args)
  );
}

/** Keeps the result facts Claude drops when it relays a loopback result as text. */
export function recordCliLoopbackPresentation(
  candidate: CliLoopbackCall,
  toolName: string,
  call: { outcome: string; result?: unknown },
): void {
  // A sign-in request can arrive as an error result; only the browser tab needs success.
  const result = candidate.ambiguous ? undefined : call.result;
  candidate.browserTab =
    toolName === "browser" && call.outcome === "completed"
      ? readToolResultDetails(result)?.browserTab
      : undefined;
  candidate.mcpConnect = readMcpConnectAction(result);
}

/** A sign-in request can arrive as a failed call (URL elicitation -32042) or a completed one. */
export function readCliCallMcpConnect(call: object): McpConnectAction | undefined {
  return readMcpConnectAction("result" in call ? call.result : undefined);
}

export function createAskUserDeadlineTracking(
  activeTools: ReadonlyMap<string, ActiveCliTool>,
  isOverflowed: () => boolean,
) {
  const deadlines = new WeakMap<CliLoopbackCall, number>();
  let onChange: (() => void) | undefined;
  let selected: number | undefined;
  const selectDeadline = () => {
    if (isOverflowed()) {
      return undefined;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const { loopbackCall: call, loopbackAmbiguous } of activeTools.values()) {
      if (!call || loopbackAmbiguous || call.ambiguous) {
        continue;
      }
      earliest = Math.min(earliest, deadlines.get(call) ?? Number.POSITIVE_INFINITY);
    }
    return Number.isFinite(earliest) ? earliest : undefined;
  };
  const refresh = () => {
    const nextDeadline = selectDeadline();
    if (nextDeadline === selected) {
      return;
    }
    selected = nextDeadline;
    onChange?.();
  };
  const clear = (call: CliLoopbackCall) => {
    deadlines.delete(call);
    refresh();
  };
  const update = (call: CliLoopbackCall, toolName: string, args: Record<string, unknown>) => {
    deadlines.delete(call);
    if (toolName === "ask_user") {
      try {
        deadlines.set(call, Date.now() + resolveQuestionTimeoutMs(args.timeoutSeconds));
      } catch {
        // Invalid timeout input must not arm a watchdog deadline.
      }
    }
    refresh();
  };
  return {
    clear,
    update,
    refresh,
    get: () => selected,
    setOnChange: (listener: (() => void) | undefined) => {
      onChange = listener;
    },
  };
}
