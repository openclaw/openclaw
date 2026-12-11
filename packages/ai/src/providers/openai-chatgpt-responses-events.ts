import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parseRetryAfterHeadersTiming } from "../internal/retry-after.js";
import {
  responsesRequestLifecycle,
  withResponsesRequestAcceptance,
} from "../transports/openai-responses-request-lifecycle.js";
import { createResponseModelTracker } from "../transports/openai-transport-shared.js";
import type { StreamOptions } from "../types.js";
import { providerRetryAfterSuffix } from "../utils/provider-error.js";

export class CodexApiError extends Error {
  readonly code?: string;
  readonly status?: number;
  readonly headers?: Headers;
  readonly retryAfterPolicy?: "header-only";
  readonly payload?: Record<string, unknown>;

  constructor(
    message: string,
    options?: {
      code?: string;
      status?: number;
      headers?: Headers;
      payload?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    const seconds = parseRetryAfterHeadersTiming(options?.headers)?.explicitSeconds;
    super(seconds === undefined ? message : message + providerRetryAfterSuffix(seconds));
    this.name = "CodexApiError";
    this.code = options?.code;
    this.status = options?.status;
    this.headers = options?.headers;
    if (seconds !== undefined) {
      this.retryAfterPolicy = "header-only";
    }
    this.payload = options?.payload;
    this.cause = options?.cause;
  }
}

function extractCodexEventError(event: Record<string, unknown>): {
  code?: string;
  message?: string;
} {
  const nested = isRecord(event.error) ? event.error : undefined;
  const read = (field: "code" | "message") =>
    typeof event[field] === "string"
      ? event[field]
      : typeof nested?.[field] === "string"
        ? nested[field]
        : undefined;
  return { code: read("code"), message: read("message") };
}

export async function* mapCodexEvents(
  events: AsyncIterable<Record<string, unknown>>,
  initialResponseHeaders?: Headers,
  options?: Pick<StreamOptions, "signal">,
): AsyncGenerator<Record<string, unknown>> {
  const responseModelTracker = createResponseModelTracker();
  responseModelTracker.begin(initialResponseHeaders);
  for await (const event of withResponsesRequestAcceptance(
    events,
    responsesRequestLifecycle.get(options),
    options?.signal,
  )) {
    responseModelTracker.observeEvent(event);
    const type = typeof event.type === "string" ? event.type : undefined;
    if (!type) {
      continue;
    }

    if (type === "error") {
      const { code, message } = extractCodexEventError(event);
      throw new CodexApiError(`Codex error: ${message || code || JSON.stringify(event)}`, {
        code,
        payload: event,
      });
    }

    if (
      type === "response.done" ||
      type === "response.completed" ||
      type === "response.incomplete"
    ) {
      const response = isRecord(event.response) ? event.response : undefined;
      const normalizedResponse = response
        ? {
            ...response,
            status: normalizeCodexStatus(response.status),
            model: responseModelTracker.resolve(),
          }
        : response;
      yield {
        ...event,
        type: type === "response.done" ? "response.completed" : type,
        response: normalizedResponse,
      };
      return;
    }

    yield event;
  }
}

function normalizeCodexStatus(status: unknown) {
  switch (status) {
    case "completed":
    case "incomplete":
    case "failed":
    case "cancelled":
    case "queued":
    case "in_progress":
      return status;
    default:
      return undefined;
  }
}
