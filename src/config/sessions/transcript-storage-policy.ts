import { AsyncLocalStorage } from "node:async_hooks";
import { getRuntimeConfigSnapshot } from "../runtime-snapshot.js";

export type TranscriptStorage = "v1" | "v2";

const requestStorage = new AsyncLocalStorage<TranscriptStorage>();

export function withNewTranscriptStorage<T>(storage: TranscriptStorage, run: () => T): T {
  return requestStorage.run(storage, run);
}

export function newTranscriptStorage(): TranscriptStorage {
  return (
    requestStorage.getStore() ?? getRuntimeConfigSnapshot()?.session?.transcriptStorage ?? "v1"
  );
}
