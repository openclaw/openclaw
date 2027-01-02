import { createSignal } from "solid-js";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";

export type RewindAttempt = ReturnType<
  ReturnType<typeof import("./chat-rewind-recovery.ts").rewindRecoveriesForPane>["begin"]
>;

const [loaded, setLoaded] = createSignal<typeof import("./chat-rewind-recovery.ts") | undefined>(
  undefined,
  { ownedWrite: true },
);

export const loadedRewindRecovery = loaded;

export async function loadRewindRecovery() {
  const recovery = await retryControlUiImport(() => import("./chat-rewind-recovery.ts"));
  setLoaded(() => recovery);
  return recovery;
}
