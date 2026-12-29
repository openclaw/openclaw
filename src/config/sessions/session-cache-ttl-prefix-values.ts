import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isCacheTtlTouch,
  readCacheTtlCheckpoint,
} from "../../agents/embedded-agent-runner/cache-ttl-checkpoint.js";
import type { CacheTtlProjectionPrefix } from "./session-accessor.sqlite-contract.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";

export function startsCacheTtlProjectionPrefix(entry: unknown): boolean {
  return (
    isIndexedSessionEntry(entry) &&
    (entry.type === "reset" || Boolean(readCacheTtlCheckpoint([entry])))
  );
}

export function collectCacheTtlProjectionPrefix(
  anchor: { id: string; entry: unknown },
  preceding: Iterable<unknown>,
): CacheTtlProjectionPrefix | undefined {
  if (startsCacheTtlProjectionPrefix(anchor.entry)) {
    return undefined;
  }
  const prefix: Record<string, unknown>[] = [];
  for (const entry of preceding) {
    if (
      !isIndexedSessionEntry(entry) ||
      (entry.type !== "reset" &&
        (entry.type !== "custom" ||
          entry.customType !== "openclaw.cache-ttl" ||
          isCacheTtlTouch(entry.data)))
    ) {
      continue;
    }
    if (isRecord(entry)) {
      prefix.push(entry);
    }
    if (startsCacheTtlProjectionPrefix(entry)) {
      break;
    }
  }
  return prefix.length ? { anchorIds: [anchor.id], entries: prefix.toReversed() } : undefined;
}
