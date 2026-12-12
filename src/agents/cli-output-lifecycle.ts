import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessage } from "../infra/errors.js";
import type {
  CliBackendConfig,
  CliBackendParseJsonlLifecycleEvent,
  CliBackendParsedJsonlLifecycleEvent,
} from "../plugins/cli-backend.types.js";
import type { CliCompactionDelta } from "./cli-output-contracts.js";

export function parseCliBackendLifecycleLine(params: {
  line: string;
  backendId: string;
  backend: CliBackendConfig;
  parse?: CliBackendParseJsonlLifecycleEvent;
  observe?: (line: string) => void;
}): { events: readonly CliBackendParsedJsonlLifecycleEvent[] } | { errorText: string } | undefined {
  if (!params.parse && !params.observe) {
    return undefined;
  }
  try {
    params.observe?.(params.line);
    const parsed = params.parse?.(params.line, {
      backendId: params.backendId,
      backend: params.backend,
    });
    if (parsed == null) {
      return undefined;
    }
    return { events: "kind" in parsed ? [parsed] : parsed };
  } catch (error) {
    return {
      errorText: truncateUtf16Safe(
        `CLI backend ${params.backendId} JSONL lifecycle parser failed: ${formatErrorMessage(error)}`,
        500,
      ),
    };
  }
}

export function projectCliBackendLifecycleEvent(
  event: CliBackendParsedJsonlLifecycleEvent,
): CliCompactionDelta {
  if (event.phase === "start") {
    return { phase: "start" };
  }
  // Copy only the contract fields; this delta is published verbatim on the agent event.
  return {
    phase: "end",
    completed: event.completed,
    ...(event.trigger ? { trigger: event.trigger } : {}),
    ...(event.tokensBefore !== undefined ? { tokensBefore: event.tokensBefore } : {}),
    ...(event.tokensAfter !== undefined ? { tokensAfter: event.tokensAfter } : {}),
  };
}
