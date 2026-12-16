import { isRecord } from "@openclaw/normalization-core/record-coerce";

export const CODE_MODE_STORE_CUSTOM_TYPE = "openclaw.code-mode-store";
export type CodeModeStoreWrite = { value: unknown; networkContent: boolean } | null;
/** Writes by namespace: `null` is the session owner, a string is a participant profile ID. */
export type CodeModeStoreWrites = Map<string | null, Map<string, CodeModeStoreWrite>>;

export function readCodeModeStoreKey(key: unknown): string {
  if (typeof key !== "string" || key.length === 0 || key.length > 256) {
    throw new TypeError(
      "Code Mode store key must be a non-empty string of at most 256 characters.",
    );
  }
  return key;
}

export function collectCodeModeStoreWrites(
  entries: Iterable<unknown>,
  incremental = false,
): CodeModeStoreWrites {
  const writes: CodeModeStoreWrites = new Map();
  for (const entry of entries) {
    if (
      !isRecord(entry) ||
      entry.type !== "custom" ||
      entry.customType !== CODE_MODE_STORE_CUSTOM_TYPE
    ) {
      continue;
    }
    const data = entry.data;
    if (
      !isRecord(data) ||
      !isRecord(data.set) ||
      !Array.isArray(data.delete) ||
      !isRecord(data.networkContent) ||
      (data.participantProfileId !== undefined &&
        (typeof data.participantProfileId !== "string" || data.participantProfileId.length === 0))
    ) {
      throw new Error(
        "Code Mode session store contains an invalid transcript entry; repair the session before using store/load.",
      );
    }
    const namespace =
      typeof data.participantProfileId === "string" ? data.participantProfileId : null;
    let scoped = writes.get(namespace);
    if (!scoped) {
      scoped = new Map();
      writes.set(namespace, scoped);
    }
    for (const [key, value] of Object.entries(data.set)) {
      const networkContent = data.networkContent[key];
      if (typeof networkContent !== "boolean") {
        throw new Error(
          "Code Mode session store contains invalid content provenance; repair the session before using store/load.",
        );
      }
      scoped.set(readCodeModeStoreKey(key), { value, networkContent });
    }
    for (const key of data.delete) {
      const name = readCodeModeStoreKey(key);
      if (incremental) {
        scoped.set(name, null);
      } else {
        scoped.delete(name);
      }
    }
  }
  return writes;
}
