import { onSettled } from "solid-js";
import { listen } from "../../lib/reactive/listener.ts";

type Position = { fingerprint: string; open: boolean; top: number };
type Reader = {
  providerId: string;
  collectionId: string;
  fingerprint: string;
  defaultOpen: boolean;
  details: HTMLDetailsElement;
  list: HTMLUListElement;
};
const visits = new WeakMap<NavigationHistoryEntry, Map<string, Position>>();

export function createCollectionReaderHistory(scopeKey: () => number) {
  const navigation = globalThis.navigation;
  let entry = navigation?.currentEntry;
  if (!entry) {
    return undefined;
  }
  const readers = new Map<string, Reader>();
  function restore(visit: NavigationHistoryEntry, key: string, reader: Reader) {
    const positions = visits.get(visit);
    const saved = positions?.get(key);
    positions?.delete(key);
    const match = saved?.fingerprint === reader.fingerprint ? saved : undefined;
    reader.details.open = match?.open ?? reader.defaultOpen;
    reader.list.scrollTop = match?.top ?? 0;
  }
  onSettled(() =>
    listen(navigation, "currententrychange", () => {
      const previous = entry;
      entry = navigation.currentEntry;
      if (!previous || !entry || previous.key === entry.key) {
        return;
      }
      const positions = new Map<string, Position>();
      for (const [key, reader] of readers) {
        const open = reader.details.open;
        const top = open ? reader.list.scrollTop : 0;
        if (open !== reader.defaultOpen || top !== 0) {
          positions.set(key, { fingerprint: reader.fingerprint, open, top });
        }
        restore(entry, key, reader);
      }
      if (positions.size) {
        visits.set(previous, positions);
      }
    }),
  );
  return {
    present(reader: Reader) {
      const key = JSON.stringify([scopeKey(), reader.providerId, reader.collectionId]);
      readers.set(key, reader);
      if (entry) {
        restore(entry, key, reader);
      }
      return () => {
        readers.delete(key);
      };
    },
  };
}
