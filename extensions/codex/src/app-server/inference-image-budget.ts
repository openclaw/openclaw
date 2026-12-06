import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";

const MIB = 1024 * 1024;

/**
 * Request-local byte budget for inline images in outgoing Codex model requests.
 *
 * Native Codex keeps every image it has seen as an inline data URL and resends the
 * whole history on each full request. Compaction is token-triggered, and images are
 * cheap in tokens but large in bytes, so history can pass the relay body limit long
 * before compaction runs. The compaction request then carries the same bytes.
 *
 * Above the high watermark, the relay replaces the oldest inline images in the
 * outgoing request with a short text stub. Inline images are `input_image` data URLs
 * (user messages and tool outputs) and native `image_generation_call` results.
 * Saved native history is not changed.
 */
export type CodexInferenceImageBudget = Readonly<{
  /** Decoded request size above which older inline images are retired. */
  highWatermarkBytes: number;
  /**
   * Size a request is trimmed toward on the first crossing. Later trims move in
   * steps of `highWatermarkBytes - lowWatermarkBytes` so the retired set (and the
   * cached prompt prefix) changes only when the request crosses another step.
   */
  lowWatermarkBytes: number;
  /** Most recent inline images before the current turn that are always kept. */
  keepRecentImages: number;
}>;

export const CODEX_INFERENCE_IMAGE_BUDGET: CodexInferenceImageBudget = {
  highWatermarkBytes: 28 * MIB,
  lowWatermarkBytes: 20 * MIB,
  keepRecentImages: 4,
};

/** Paths whose full-history bodies are budgeted. Guardian and media endpoints are not. */
export function isCodexInferenceImageBudgetPath(path: string): boolean {
  return path === "/responses" || path === "/responses/compact";
}

type InlineImage = {
  /** The object replaced in the outgoing request: an image part or a whole item. */
  value: JsonObject;
  item: JsonObject;
  bytes: number;
  imageBytes: number;
  /** Native image generation results are whole items, not content parts. */
  generated: boolean;
};

const MAX_SOURCE_CHARS = 240;

function formatOmittedImageStub(imageBytes: number, source?: string): string {
  return (
    `[image omitted to fit request size: ${imageBytes} bytes; ` +
    (source ? `${source}; ` : "") +
    "view it again if needed]"
  );
}

function isUserMessage(item: JsonValue): boolean {
  return (
    isJsonObject(item) &&
    item.role === "user" &&
    (item.type === undefined || item.type === "message")
  );
}

function inlineImageUrl(value: JsonObject): string | undefined {
  const url = value.image_url;
  return value.type === "input_image" && typeof url === "string" && url.startsWith("data:")
    ? url
    : undefined;
}

/** Native image generation replays its base64 output in an item's `result`. */
function generatedImageResult(item: JsonObject): string | undefined {
  const result = item.type === "image_generation_call" ? item.result : undefined;
  return typeof result === "string" && result.length > 0 ? result : undefined;
}

function collectInlineImages(value: JsonValue, item: JsonObject, out: InlineImage[]) {
  if (value === item) {
    const result = generatedImageResult(item);
    if (result !== undefined) {
      out.push({
        value: item,
        item,
        bytes: Buffer.byteLength(JSON.stringify(item)),
        imageBytes: Buffer.byteLength(result),
        generated: true,
      });
      return;
    }
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectInlineImages(entry, item, out);
    }
    return;
  }
  if (!isJsonObject(value)) {
    return;
  }
  const imageUrl = inlineImageUrl(value);
  if (imageUrl !== undefined) {
    out.push({
      value,
      item,
      bytes: Buffer.byteLength(JSON.stringify(value)),
      imageBytes: Buffer.byteLength(imageUrl),
      generated: false,
    });
    return;
  }
  for (const entry of Object.values(value)) {
    if (entry !== undefined) {
      collectInlineImages(entry, item, out);
    }
  }
}

function sanitizeSource(text: string): string {
  // The stub is plain text inside brackets; keep it on one line and bounded.
  let flat = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    flat +=
      code < 0x20 || code === 0x7f || char === "[" || char === "]" || char === ";" ? " " : char;
  }
  flat = flat.replace(/ {2,}/gu, " ").trim();
  return flat.length > MAX_SOURCE_CHARS ? flat.slice(0, MAX_SOURCE_CHARS - 1) + "…" : flat;
}

function describeCall(call: JsonObject | undefined): string | undefined {
  if (!call) {
    return undefined;
  }
  const name = typeof call.name === "string" ? sanitizeSource(call.name) : "";
  const raw = typeof call.arguments === "string" ? call.arguments : call.input;
  let path: unknown;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isJsonObject(parsed)) {
        path = parsed.path ?? parsed.file_path ?? parsed.image_path;
      }
    } catch {
      // Free-form tool input has no recoverable path.
    }
  }
  if (typeof path === "string" && path.trim()) {
    return `${name ? name + " " : ""}path ${sanitizeSource(path)}`;
  }
  return name ? `output of ${name}` : undefined;
}

function sourceOf(item: JsonObject, calls: Map<string, JsonObject>): string | undefined {
  if (generatedImageResult(item) !== undefined) {
    return "generated by image_generation";
  }
  if (isUserMessage(item)) {
    return "from an earlier user message";
  }
  const callId = item.call_id;
  return typeof callId === "string" ? describeCall(calls.get(callId)) : undefined;
}

function replaceImages(value: JsonValue, stubs: Map<JsonObject, JsonObject>): JsonValue {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const replaced = replaceImages(entry, stubs);
      changed ||= replaced !== entry;
      return replaced;
    });
    return changed ? next : value;
  }
  if (!isJsonObject(value)) {
    return value;
  }
  const stub = stubs.get(value);
  if (stub) {
    return stub;
  }
  let next: JsonObject | undefined;
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) {
      continue;
    }
    const replaced = replaceImages(entry, stubs);
    if (replaced !== entry) {
      next ??= { ...value };
      next[key] = replaced;
    }
  }
  return next ?? value;
}

export type CodexInferenceImageBudgetResult = Readonly<{
  body: JsonObject;
  retiredImages: number;
  retiredBytes: number;
}>;

/**
 * Returns a request-local copy of `body` with older inline images replaced, or
 * `undefined` when the request is within budget or nothing may be retired. The
 * input object is never mutated: callers may retain it as the saved native request.
 *
 * Images at or after the last user message (the current turn) and the most recent
 * `keepRecentImages` before it are never retired. Incremental WebSocket deltas
 * (`previous_response_id`) only carry new items and are left unchanged.
 */
export function fitCodexInferenceImageBudget(
  body: JsonObject,
  bodyBytes: number,
  budget: CodexInferenceImageBudget = CODEX_INFERENCE_IMAGE_BUDGET,
): CodexInferenceImageBudgetResult | undefined {
  const { highWatermarkBytes: high, lowWatermarkBytes: low } = budget;
  if (bodyBytes <= high || body.previous_response_id != null || !Array.isArray(body.input)) {
    return undefined;
  }
  const input = body.input;
  const currentTurn = input.findLastIndex(isUserMessage);
  if (currentTurn <= 0) {
    return undefined;
  }
  const calls = new Map<string, JsonObject>();
  const images: InlineImage[] = [];
  for (const [index, item] of input.entries()) {
    if (!isJsonObject(item)) {
      continue;
    }
    if (
      (item.type === "function_call" || item.type === "custom_tool_call") &&
      typeof item.call_id === "string"
    ) {
      calls.set(item.call_id, item);
    }
    if (index < currentTurn) {
      collectInlineImages(item, item, images);
    }
  }
  const retirable = images.slice(0, Math.max(0, images.length - budget.keepRecentImages));
  // Trim in fixed steps of the watermark gap. Within one step the same oldest images
  // are retired on every request, so the outgoing prefix stays byte-stable.
  const step = Math.max(1, high - low);
  const target = Math.ceil((bodyBytes - high) / step) * step;
  const stubs = new Map<JsonObject, JsonObject>();
  let retiredBytes = 0;
  for (const image of retirable) {
    if (retiredBytes >= target) {
      break;
    }
    const text = formatOmittedImageStub(image.imageBytes, sourceOf(image.item, calls));
    // A content part becomes a text part in place. An image generation item has no
    // text field, so the whole item becomes an assistant note in the same position.
    const stub: JsonObject = image.generated
      ? { type: "message", role: "assistant", content: [{ type: "output_text", text }] }
      : { type: "input_text", text };
    const saved = image.bytes - Buffer.byteLength(JSON.stringify(stub));
    if (saved <= 0) {
      continue;
    }
    stubs.set(image.value, stub);
    retiredBytes += saved;
  }
  if (stubs.size === 0) {
    return undefined;
  }
  return {
    body: { ...body, input: replaceImages(input, stubs) },
    retiredImages: stubs.size,
    retiredBytes,
  };
}
