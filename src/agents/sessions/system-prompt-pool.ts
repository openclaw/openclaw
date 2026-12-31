import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  cloneTranscriptEnvelope,
  isOwnedTranscriptPayload,
  retainOwnedTranscriptPayload,
} from "../../config/sessions/transcript-json.js";
import { LruCache } from "../../infra/lru-cache.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { FileEntry } from "./session-manager-types.js";

const prefixes = resolveGlobalSingleton(
  Symbol.for("openclaw.systemPromptPrefixes"),
  () => new LruCache<string>(128, { maxBytes: 32 * 1024 ** 2, sizeOf: (text) => text.length * 2 }),
  (cache) => cache.clear(),
);

export function shareSystemPromptPrefix(text: string): string {
  if (text.length < 1024) {
    return text;
  }
  const existing = prefixes.peek(text);
  if (existing !== undefined) {
    prefixes.get(existing);
    return existing;
  }
  const owned = Buffer.from(text, "utf16le").toString("utf16le");
  prefixes.set(owned, owned);
  return owned;
}

export function shareSessionSystemPrompt<T extends FileEntry>(entry: T): T {
  if (entry.type !== "custom" || entry.customType !== "openclaw.system-prompt") {
    return entry;
  }
  const data = entry.data;
  if (!isRecord(data)) {
    return entry;
  }
  const shared = cloneTranscriptEnvelope(data);
  if (typeof shared.prefix === "string") {
    shared.prefix = shareSystemPromptPrefix(shared.prefix);
  }
  if (typeof shared.renderedPrefix === "string") {
    shared.renderedPrefix = shareSystemPromptPrefix(shared.renderedPrefix);
  }
  const prepared = {
    ...entry,
    data: Object.freeze(shared),
  };
  if (isOwnedTranscriptPayload(entry)) {
    retainOwnedTranscriptPayload(Object.freeze(prepared));
  }
  return prepared;
}
