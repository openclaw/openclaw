import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import type { GetReplyOptions, PreparedAgentRunStart } from "./get-reply-options.types.js";

const observedStart = Symbol("observedAgentRunStart");
type StartObserver = (
  start: Pick<PreparedAgentRunStart, "runId" | "executionIdentityToken">,
) => void;
type RunStartOptions = Pick<GetReplyOptions, "onAgentRunStart" | "onPreparedAgentRunStart"> & {
  [observedStart]?: StartObserver;
};

export function pickAgentRunStart(options: RunStartOptions | undefined): RunStartOptions {
  return {
    onAgentRunStart: options?.onAgentRunStart,
    onPreparedAgentRunStart: options?.onPreparedAgentRunStart,
    [observedStart]: options?.[observedStart],
  };
}

/** Keep completion acknowledgment synchronous after transcript preparation has finished. */
export function notifyPreparedAgentRunStart(
  options: RunStartOptions | undefined,
  start: PreparedAgentRunStart,
): unknown {
  options?.[observedStart]?.(start);
  if (options?.onPreparedAgentRunStart) {
    return options.onPreparedAgentRunStart(start);
  }
  if (options?.onAgentRunStart) {
    warnLegacyAgentRunStart();
    return options.onAgentRunStart(
      start.runId,
      start.executionIdentityToken,
      start.options,
      start.transcriptStart,
    );
  }
  return undefined;
}

export function warnLegacyAgentRunStart(): void {
  warnPluginSdkDeprecation({
    family: "reply-run-start",
    method: "onAgentRunStart",
    replacement: "onPreparedAgentRunStart",
    code: "DEP_SESSION_PERSISTENCE",
  });
}

export function observeAgentRunId(
  options: RunStartOptions | undefined,
  observe: StartObserver,
): RunStartOptions {
  return {
    [observedStart]: (start) => {
      observe(start);
      options?.[observedStart]?.(start);
    },
  };
}

/** Observe either public callback contract without discarding completion ownership. */
export function observeAgentRunStart(
  options: RunStartOptions | undefined,
  observe: StartObserver,
): RunStartOptions {
  if (!options?.onPreparedAgentRunStart && !options?.onAgentRunStart) {
    return observeAgentRunId(options, observe);
  }
  return {
    [observedStart]: undefined,
    onPreparedAgentRunStart: (start) => {
      observe(start);
      return notifyPreparedAgentRunStart(options, start);
    },
    onAgentRunStart: (...args) => {
      const start = { runId: args[0], executionIdentityToken: args[1] };
      observe(start);
      options?.[observedStart]?.(start);
      if (options?.onAgentRunStart) {
        warnLegacyAgentRunStart();
        return options.onAgentRunStart(...args);
      }
      return undefined;
    },
  };
}
