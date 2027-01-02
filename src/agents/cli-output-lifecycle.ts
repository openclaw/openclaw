import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessage } from "../infra/errors.js";
import type {
  CliBackendConfig,
  CliBackendParseJsonlLifecycleEvent,
  CliBackendParseJsonlRetryEvent,
  CliBackendParsedJsonlLifecycleEvent,
  CliBackendParsedJsonlRetryEvent,
} from "../plugins/cli-backend.types.js";
import type { CliCompactionDelta } from "./cli-output-contracts.js";

export function parseCliBackendLifecycleLine(params: {
  line: string;
  backendId: string;
  backend: CliBackendConfig;
  parse?: CliBackendParseJsonlLifecycleEvent;
  parseRetry?: CliBackendParseJsonlRetryEvent;
  observe?: (line: string) => void;
}):
  | {
      events: readonly CliBackendParsedJsonlLifecycleEvent[];
      retry?: CliBackendParsedJsonlRetryEvent;
    }
  | { errorText: string }
  | undefined {
  if (!params.parse && !params.parseRetry && !params.observe) {
    return undefined;
  }
  try {
    params.observe?.(params.line);
    const context = { backendId: params.backendId, backend: params.backend };
    const parsed = params.parse?.(params.line, context);
    if (parsed == null) {
      const retry = params.parseRetry?.(params.line, context);
      return retry ? { events: [], retry } : undefined;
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
  return {
    phase: "end",
    completed: event.completed,
    ...(event.trigger ? { trigger: event.trigger } : {}),
    ...(event.tokensBefore !== undefined ? { tokensBefore: event.tokensBefore } : {}),
    ...(event.tokensAfter !== undefined ? { tokensAfter: event.tokensAfter } : {}),
  };
}
