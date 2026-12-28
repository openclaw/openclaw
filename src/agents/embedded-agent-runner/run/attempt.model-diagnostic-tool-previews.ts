import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import type { ToolCall } from "../../../llm/types.js";

export function isNormalizedToolCall(value: unknown): value is ToolCall {
  if (!isRecord(value) || value.type !== "toolCall") {
    return false;
  }
  return (
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    typeof value.name === "string" &&
    value.name.trim().length > 0 &&
    isRecord(value.arguments)
  );
}

type ToolPreview = {
  id: string;
  name: string;
  raw: string;
  prefix: string;
  fragment: boolean;
  fragments?: { end: number; decision: { confirmed?: boolean } }[];
  decision: { confirmed?: boolean };
};

function confirmRetainedValues(preview: ToolPreview, text: string) {
  const fragments = preview.fragments;
  if (!fragments || !text.startsWith(preview.prefix)) {
    return;
  }
  const value = preview.prefix + preview.raw;
  let common = preview.prefix.length;
  while (common < value.length && value[common] === text[common]) {
    common++;
  }
  let index = 0;
  const tokens = /"(?:[^"\\]|\\.)*"(\s*:)?|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;
  for (const token of text.matchAll(tokens)) {
    if (token.index >= common) {
      break;
    }
    if (token[1]) {
      continue;
    }
    const quote = token[0].startsWith('"') ? 1 : 0;
    const start = Math.max(preview.prefix.length, token.index + quote);
    const end = token.index + token[0].length - quote;
    if (start >= end) {
      continue;
    }
    while (index < fragments.length) {
      const part = fragments[index];
      if (!part || part.end > common) {
        return;
      }
      const previousEnd = fragments[index - 1]?.end ?? preview.prefix.length;
      if (previousEnd >= end) {
        break;
      }
      if (part.end > start) {
        part.decision.confirmed = true;
      }
      index++;
    }
  }
}

function setPreviewDecision(preview: ToolPreview, confirmed: boolean) {
  preview.decision.confirmed = confirmed;
  for (const part of preview.fragments ?? []) {
    part.decision.confirmed = confirmed;
  }
}

function settlePreview(preview: ToolPreview, tool: ToolCall | undefined) {
  setPreviewDecision(preview, false);
  if (!tool || tool.id !== preview.id || tool.name !== preview.name || !preview.raw.trim()) {
    return;
  }
  try {
    if (!preview.fragment) {
      setPreviewDecision(preview, preview.raw === stableStringify(tool.arguments));
      return;
    }
    const value = preview.prefix + preview.raw;
    const encoded = JSON.stringify(tool.arguments);
    if (encoded.startsWith(value)) {
      setPreviewDecision(preview, true);
      return;
    }
    const sameArguments = (raw: string) => {
      try {
        const parsed: unknown = JSON.parse(raw);
        return stableStringify(parsed) === stableStringify(tool.arguments);
      } catch {
        return false;
      }
    };
    const signature = tool.argumentsSignature;
    const raw =
      signature?.value === encoded && sameArguments(signature.raw) ? signature.raw : undefined;
    if (raw?.startsWith(value) || sameArguments(value)) {
      setPreviewDecision(preview, true);
      return;
    }
    confirmRetainedValues(preview, encoded);
    if (raw) {
      confirmRetainedValues(preview, raw);
    }
  } catch {
    setPreviewDecision(preview, false);
  }
}

export class ModelToolPreviews {
  private pendingTools?: Map<number, { seed?: ToolPreview; live?: ToolPreview; end?: ToolPreview }>;

  observe(event: Record<string, unknown>, index: number, captured?: ToolCall | null) {
    const partial =
      event.type === "toolcall_end" || captured !== undefined ? undefined : event.partial;
    const block: unknown =
      captured !== undefined
        ? captured
        : event.type === "toolcall_end"
          ? event.toolCall
          : isRecord(partial) && Array.isArray(partial.content)
            ? partial.content[index]
            : undefined;
    if (
      !isNormalizedToolCall(block) ||
      (event.type === "toolcall_start" && !event.buffered && !block.partialJson)
    ) {
      return undefined;
    }
    if (event.type === "toolcall_delta" && typeof event.delta !== "string") {
      return undefined;
    }
    const tools = (this.pendingTools ??= new Map());
    const pending = tools.get(index) ?? {};
    tools.set(index, pending);
    const key =
      event.type === "toolcall_start" ? "seed" : event.type === "toolcall_end" ? "end" : "live";
    let preview = pending[key];
    if (!preview || preview.id !== block.id || preview.name !== block.name) {
      if (preview) {
        setPreviewDecision(preview, false);
      }
      const seed = pending.seed;
      const prefix =
        event.type === "toolcall_delta" &&
        seed?.id === block.id &&
        seed.name === block.name &&
        seed.fragment &&
        block.partialJson !== event.delta
          ? seed.raw
          : "";
      preview = {
        id: block.id,
        name: block.name,
        raw: "",
        prefix,
        fragment: event.type === "toolcall_delta",
        decision: {},
      };
      pending[key] = preview;
    }
    if (event.type === "toolcall_delta" && typeof event.delta === "string") {
      preview.raw += event.delta;
      if (!event.delta.trim()) {
        return preview.decision;
      }
      const fragments = (preview.fragments ??= []);
      const decision = fragments.length ? {} : preview.decision;
      fragments.push({ end: preview.prefix.length + preview.raw.length, decision });
      return decision;
    }
    try {
      const fragment = event.type === "toolcall_start" ? block.partialJson : undefined;
      preview.fragment = Boolean(fragment);
      preview.raw = fragment || stableStringify(block.arguments);
    } catch {
      preview.decision.confirmed = false;
    }
    return event.type === "toolcall_start" && !event.buffered ? undefined : preview.decision;
  }

  private terminal?: Record<string, unknown>;
  retain(result: Record<string, unknown>) {
    this.terminal = result;
  }

  reset() {
    for (const pending of this.pendingTools?.values() ?? []) {
      for (const preview of [pending.seed, pending.live, pending.end]) {
        if (preview) {
          setPreviewDecision(preview, false);
        }
      }
    }
    this.terminal = undefined;
    this.pendingTools = undefined;
  }

  settle(admittedToolAt?: (index: number) => ToolCall | undefined) {
    const result = this.terminal;
    this.terminal = undefined;
    if (!this.pendingTools) {
      return;
    }
    for (const [index, pending] of this.pendingTools) {
      const retained: unknown = Array.isArray(result?.content) ? result.content[index] : undefined;
      const accepted =
        isNormalizedToolCall(retained) &&
        (result?.stopReason === "toolUse" ||
          ((result?.stopReason === "stop" || result?.stopReason === "length") &&
            retained.async === true))
          ? retained
          : undefined;
      const admitted = admittedToolAt?.(index);
      for (const preview of [pending.seed, pending.live, pending.end]) {
        if (preview && (result || admitted)) {
          settlePreview(preview, admitted ?? accepted);
        }
      }
    }
    this.pendingTools = undefined;
  }
}
