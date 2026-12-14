import { AsyncLocalStorage } from "node:async_hooks";
import type { MemoryReadResult } from "./types.js";

type MemoryReadSource = { workspaceDir: string; relativePath: string; fileHash: string };
const observedRead = new AsyncLocalStorage<(source: MemoryReadSource) => void>();

export function currentMemoryReadObserver() {
  return observedRead.getStore();
}

export async function captureMemoryReadSource(read: () => Promise<MemoryReadResult>) {
  let source: MemoryReadSource | undefined;
  const result = await observedRead.run((value) => {
    source = value;
  }, read);
  return { result, source };
}
