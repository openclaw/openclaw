import { iterateSseFrames } from "@openclaw/ai/internal/shared";
import { asOptionalObjectRecord as record } from "@openclaw/normalization-core/record-coerce";
import type { ResponseError } from "openai/resources/responses/responses.js";
import { readResponseTextPrefix } from "../infra/http-response-body.js";

const MAX_BYTES = 128 * 1024;
const PUBLIC_ERROR_CODES = [
  "invalid_prompt",
  "rate_limit_exceeded",
  "server_error",
] satisfies ResponseError["code"][];

export async function summarizeToolSearchResponse(
  response: Response,
  toolNames: readonly string[],
) {
  const items = new Set<string>();
  let terminal: string | null = null;
  let model: string | undefined;
  let errorCode: string | undefined;
  let partial = false;
  function noteError(value: unknown) {
    if (value !== undefined) {
      errorCode = PUBLIC_ERROR_CODES.find((code) => code === value) ?? "unknown";
    }
  }
  function addItem(value: unknown) {
    if (items.size >= 12) {
      return;
    }
    const item = record(value);
    if (item?.type === "function_call") {
      items.add("function_call:" + (toolNames.find((name) => name === item.name) ?? "unknown"));
    } else {
      items.add(item?.type === "message" || item?.type === "reasoning" ? item.type : "other");
    }
  }
  try {
    const copy = response.clone();
    if (!copy.ok) {
      const { text } = await readResponseTextPrefix(copy, MAX_BYTES, { timeoutMs: 5_000 });
      noteError(record(record(JSON.parse(text))?.error)?.code);
    } else if (copy.body) {
      const reader = copy.body.getReader();
      const cancel = () => {
        void reader.cancel().catch(() => {});
      };
      const timer = setTimeout(() => {
        partial = true;
        cancel();
      }, 5_000);
      let bytes = 0;
      try {
        for await (const { frame } of iterateSseFrames(async () => {
          const chunk = await reader.read();
          bytes += chunk.value?.byteLength ?? 0;
          if (bytes > MAX_BYTES) {
            throw new Error("Response capture limit reached");
          }
          return chunk;
        })) {
          const data = frame
            .split(/\r\n|\r|\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (!data || data === "[DONE]") {
            continue;
          }
          const event = record(JSON.parse(data));
          const envelope = record(event?.response);
          if (typeof envelope?.model === "string") {
            model = /^gpt-5\.4-mini(?:-\d{4}-\d{2}-\d{2})?$/.test(envelope.model)
              ? envelope.model
              : "other";
          }
          if (
            event?.type === "response.output_item.done" ||
            event?.type === "response.output_item.added"
          ) {
            addItem(event.item);
          }
          if (
            event?.type === "response.completed" ||
            event?.type === "response.failed" ||
            event?.type === "response.incomplete" ||
            event?.type === "error"
          ) {
            terminal = event.type;
            noteError(record(envelope?.error ?? event.error)?.code ?? event.code);
            if (Array.isArray(envelope?.output)) {
              envelope.output.slice(0, 12).forEach(addItem);
            }
            break;
          }
        }
      } finally {
        clearTimeout(timer);
        cancel();
        reader.releaseLock();
      }
    }
  } catch {
    partial = true;
  }
  return { http: response.status, model, terminal, errorCode, items: [...items], partial };
}
