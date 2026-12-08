import { createSignal, onSettled } from "solid-js";
import type { HistoryEntryLifecycle } from "../../app/browser.ts";

type ReaderPosition = { fingerprint: string; open: boolean; top: number };
type EntryPositions = Map<string, ReaderPosition>;
const savedByHistory = new WeakMap<HistoryEntryLifecycle, Map<string, EntryPositions>>();
const MAX_SAVED_ENTRIES = 50;

export function createCollectionReaderHistory(
  history: HistoryEntryLifecycle | undefined,
  scopeKey: () => number,
) {
  if (!history) {
    return undefined;
  }
  const saved = savedByHistory.get(history) ?? new Map<string, EntryPositions>();
  savedByHistory.set(history, saved);
  const [entryKey, setEntryKey] = createSignal(history.currentKey());
  const readers = new Set<(positions: EntryPositions) => void>();

  onSettled(() =>
    history.subscribeBeforeNavigation(({ departingKey, arrivingKey }) => {
      if (departingKey && readers.size > 0) {
        const positions: EntryPositions = new Map();
        for (const capture of readers) {
          capture(positions);
        }
        saved.delete(departingKey);
        if (positions.size > 0) {
          saved.set(departingKey, positions);
          if (saved.size > MAX_SAVED_ENTRIES) {
            const oldest = saved.keys().next();
            if (!oldest.done) {
              saved.delete(oldest.value);
            }
          }
        }
      }
      setEntryKey(arrivingKey);
    }),
  );

  return {
    entryKey,
    scopeKey,
    present(input: {
      entry: string | null;
      scope: number;
      providerId: string;
      collectionId: string;
      fingerprint: string;
      defaultOpen: boolean;
      details: HTMLDetailsElement;
      list: HTMLUListElement;
    }): (() => void) | undefined {
      const { entry, scope, providerId, collectionId, fingerprint, defaultOpen, details, list } =
        input;
      const key = JSON.stringify([scope, providerId, collectionId]);
      const positions = entry ? saved.get(entry) : undefined;
      const position = positions?.get(key);
      positions?.delete(key);
      const restored = position?.fingerprint === fingerprint ? position : undefined;
      details.open = restored?.open ?? defaultOpen;
      list.scrollTop = restored?.top ?? 0;
      if (!entry) {
        return undefined;
      }
      const capture = (target: EntryPositions) => {
        const open = details.open;
        const top = open ? list.scrollTop : 0;
        if (open !== defaultOpen || top !== 0) {
          target.set(key, { fingerprint, open, top });
        }
      };
      readers.add(capture);
      return () => {
        readers.delete(capture);
      };
    },
  };
}
