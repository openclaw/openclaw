import type { ChatSessionSnapshot } from "./session-snapshot-contract.ts";
import type { SessionSnapshotStore } from "./session-snapshot-store.ts";

const stringifyFixture = JSON.stringify;

export function writeSnapshotFixture(
  store: SessionSnapshotStore,
  key: string,
  snapshot: ChatSessionSnapshot,
): void {
  let weight = 0;
  try {
    weight = stringifyFixture(snapshot).length;
  } catch {}
  store.write(key, snapshot, weight);
}
