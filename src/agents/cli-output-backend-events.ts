import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessage } from "../infra/errors.js";
import type {
  CliBackendConfig,
  CliBackendParseJsonlEvent,
  CliBackendParsedJsonlEvent,
} from "../plugins/cli-backend.types.js";

/** Decode backend events without letting a plugin parser throw through stream handling. */
export function parseCliBackendEventsLine(params: {
  line: string;
  backendId: string;
  backend: CliBackendConfig;
  parse?: CliBackendParseJsonlEvent;
}): { events: readonly CliBackendParsedJsonlEvent[] } | { errorText: string } | undefined {
  if (!params.parse) {
    return undefined;
  }
  try {
    const parsed = params.parse(params.line, {
      backendId: params.backendId,
      backend: params.backend,
    });
    return parsed == null ? undefined : { events: "kind" in parsed ? [parsed] : parsed };
  } catch (error) {
    return {
      errorText: truncateUtf16Safe(
        `CLI backend ${params.backendId} JSONL parser failed: ${formatErrorMessage(error)}`,
        500,
      ),
    };
  }
}
