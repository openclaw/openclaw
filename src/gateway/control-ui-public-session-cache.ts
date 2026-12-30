import { createHash } from "node:crypto";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { onInternalSessionTranscriptUpdate } from "../sessions/transcript-events.js";

const MAX_ENTRIES = 128;
const MAX_BYTES = 16 * 1024 * 1024;

export type PublicSessionRepresentation = {
  readonly body: string | Buffer;
  readonly etag: string;
  readonly expiresAt?: number;
  isCurrent(): boolean;
};

export function publicSessionRepresentationEtag(body: string | Buffer): string {
  return `"${createHash("sha256").update(body).digest("base64url")}"`;
}

export function weakEtag(etag: string): string {
  return etag.startsWith("W/") ? etag : `W/${etag}`;
}

export type PublicSessionRepresentationKind = "transcript" | "card";

type Entry = {
  sessionKey: string;
  kind: PublicSessionRepresentationKind;
  bytes: number;
  representation?: PublicSessionRepresentation;
};

export function createPublicSessionRepresentationCache() {
  const entries = new Map<string, Entry>();
  let bytes = 0;
  const remove = (key: string, entry: Entry) => {
    bytes -= entry.bytes;
    entries.delete(key);
  };
  const invalidate = (sessionKey?: string, runtimeOnly = false) => {
    for (const [key, entry] of entries) {
      if (
        (!sessionKey || entry.sessionKey === sessionKey) &&
        (!runtimeOnly || entry.kind === "card")
      ) {
        remove(key, entry);
      }
    }
  };
  const stop = [
    sessionChanges.subscribe((change) => {
      const runtimeOnly =
        change.scope === "runtime" ||
        change.scope === "agent-runs" ||
        change.scope === "subagent-runs";
      invalidate("sessionKey" in change ? change.sessionKey : undefined, runtimeOnly);
    }),
    onInternalSessionTranscriptUpdate((update) =>
      invalidate(update.target?.sessionKey ?? update.sessionKey),
    ),
  ];
  return {
    get(key: string): PublicSessionRepresentation | undefined {
      const entry = entries.get(key);
      if (!entry) {
        return undefined;
      }
      const expiresAt = entry.representation?.expiresAt;
      if (expiresAt !== undefined && expiresAt <= Date.now()) {
        remove(key, entry);
        return undefined;
      }
      if (entry.representation) {
        entries.delete(key);
        entries.set(key, entry);
      }
      return entry.representation;
    },
    begin(key: string, sessionKey: string, kind: PublicSessionRepresentationKind) {
      const previous = entries.get(key);
      if (previous) {
        remove(key, previous);
      }
      while (entries.size >= MAX_ENTRIES) {
        const oldest = entries.entries().next().value;
        if (!oldest) {
          break;
        }
        remove(...oldest);
      }
      const entry: Entry = {
        sessionKey,
        kind,
        bytes: 0,
      };
      entries.set(key, entry);
      const isCurrent = () => entries.get(key) === entry;
      return {
        isCurrent,
        complete(
          body: string | Buffer,
          maxAgeMs?: number,
        ): PublicSessionRepresentation | undefined {
          if (!isCurrent()) {
            return undefined;
          }
          const representation: PublicSessionRepresentation = {
            body,
            expiresAt: maxAgeMs === undefined ? undefined : Date.now() + maxAgeMs,
            etag: publicSessionRepresentationEtag(body),
            isCurrent,
          };
          const size = Buffer.byteLength(body);
          if (size > MAX_BYTES) {
            remove(key, entry);
            return representation;
          }
          entries.delete(key);
          entries.set(key, entry);
          for (const [oldestKey, oldest] of entries) {
            if (bytes + size <= MAX_BYTES) {
              break;
            }
            remove(oldestKey, oldest);
          }
          entry.bytes = size;
          entry.representation = representation;
          bytes += size;
          return representation;
        },
        cancel() {
          if (entries.get(key) === entry) {
            remove(key, entry);
          }
        },
      };
    },
    dispose() {
      for (const unsubscribe of stop) {
        unsubscribe();
      }
      invalidate();
    },
  };
}
