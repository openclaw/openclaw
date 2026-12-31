import { listen } from "../lib/reactive/listener.ts";

type HeldArchive = { readonly keys: readonly string[]; settle(commit: boolean): void };

const heldArchives = new Set<HeldArchive>();
const listeners = new Set<() => void>();
let commitsOnPageHide = false;

const notify = () => {
  for (const listener of listeners) {
    listener();
  }
};

export function holdArchive(archive: HeldArchive): () => void {
  heldArchives.add(archive);
  notify();
  if (!commitsOnPageHide) {
    commitsOnPageHide = true;
    listen(globalThis, "pagehide", () => {
      for (const entry of heldArchives) {
        entry.settle(true);
      }
    });
  }
  return () => {
    heldArchives.delete(archive);
    notify();
  };
}

export function subscribeHeldArchives(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const heldArchiveFor = (key: string) =>
  [...heldArchives].find((archive) => archive.keys.includes(key));

export function isArchiveHeld(key: string): boolean {
  return heldArchiveFor(key) !== undefined;
}

export function undoHeldArchive(key: string): void {
  heldArchiveFor(key)?.settle(false);
}
