import { asOptionalObjectRecord as record } from "@openclaw/normalization-core/record-coerce";
import { readResponseTextPrefix } from "../infra/http-response-body.js";

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,96}$/.test(value) ? value : undefined;
}

export async function summarizeToolSearchResponse(response: Response) {
  const items = new Set<string>();
  let terminal: string | undefined;
  let model: string | undefined;
  let errorCode: string | undefined;
  function addItem(value: unknown) {
    const item = record(value);
    const type = identifier(item?.type);
    if (type && items.size < 12) {
      items.add(
        type === "function_call" ? type + ":" + (identifier(item?.name) ?? "unknown") : type,
      );
    }
  }
  try {
    const { text, truncated } = await readResponseTextPrefix(response.clone(), 128 * 1024, {
      timeoutMs: 5_000,
    });
    if (!response.ok) {
      errorCode = identifier(record(record(JSON.parse(text))?.error)?.code);
    } else {
      const lines = text.split("\n");
      if (truncated) {
        lines.pop();
      }
      for (const line of lines) {
        if (!line.startsWith("data:")) {
          continue;
        }
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") {
          continue;
        }
        const event = record(JSON.parse(data));
        const envelope = record(event?.response);
        model = identifier(envelope?.model) ?? model;
        if (event?.type === "response.output_item.done") {
          addItem(event.item);
        }
        if (
          event?.type === "response.completed" ||
          event?.type === "response.incomplete" ||
          event?.type === "response.failed" ||
          event?.type === "error"
        ) {
          terminal = event.type;
          errorCode = identifier(record(envelope?.error ?? event.error)?.code ?? event.code);
          if (Array.isArray(envelope?.output)) {
            envelope.output.slice(0, 12).forEach(addItem);
          }
          break;
        }
      }
    }
    return {
      http: response.status,
      model,
      terminal: terminal ?? null,
      errorCode,
      items: [...items],
      truncated,
    };
  } catch {
    return { http: response.status, capture: "unavailable" };
  }
}
