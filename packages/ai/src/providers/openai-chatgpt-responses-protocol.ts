import { iterateSseFrames } from "../transports/transport-stream-shared.js";
import { streamFragmentError } from "../transports/transport-utils.js";

const OPENAI_CHATGPT_RESPONSES_SSE_FRAME_MAX_BYTES = 16 * 1024 * 1024;

export class CodexProtocolError extends Error {
  readonly payload?: unknown;

  constructor(message: string, options?: { payload?: unknown; cause?: unknown }) {
    super(message);
    this.name = "CodexProtocolError";
    this.payload = options?.payload;
    this.cause = options?.cause;
  }
}

export async function* parseOpenAIChatGptResponsesSse(
  response: Response,
): AsyncGenerator<Record<string, unknown>> {
  if (!response.body) {
    return;
  }

  const reader = response.body.getReader();
  let cancelReason: unknown;

  try {
    for await (const { frame } of iterateSseFrames(() => reader.read(), {
      max: OPENAI_CHATGPT_RESPONSES_SSE_FRAME_MAX_BYTES,
      unit: "bytes",
      message: `OpenAI ChatGPT Responses SSE frame exceeded ${OPENAI_CHATGPT_RESPONSES_SSE_FRAME_MAX_BYTES} bytes`,
    })) {
      const data = frame
        .split(/\r\n|\r|\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n")
        .trim();
      if (!data || data === "[DONE]") {
        continue;
      }
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(data) as Record<string, unknown>;
      } catch (cause) {
        throw streamFragmentError(cause, CodexProtocolError);
      }
      yield event;
    }
  } catch (error) {
    cancelReason = error;
    throw error;
  } finally {
    void reader.cancel(cancelReason).catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {}
  }
}

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";

export function resolveCodexUrl(baseUrl?: string): string {
  const raw = baseUrl && baseUrl.trim().length > 0 ? baseUrl : DEFAULT_CODEX_BASE_URL;
  const normalized = raw.replace(/\/+$/, "");
  if (normalized.endsWith("/codex/responses")) {
    return normalized;
  }
  if (normalized.endsWith("/codex")) {
    return `${normalized}/responses`;
  }
  return `${normalized}/codex/responses`;
}

export function resolveCodexWebSocketUrl(baseUrl?: string): string {
  const url = new URL(resolveCodexUrl(baseUrl));
  if (url.protocol === "https:") {
    url.protocol = "wss:";
  }
  if (url.protocol === "http:") {
    url.protocol = "ws:";
  }
  return url.toString();
}
