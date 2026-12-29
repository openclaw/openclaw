import { listen } from "../lib/reactive/listener.ts";
import { getSafeLocalStorage } from "../local-storage.ts";

const LOBSTERDEX_KEY = "openclaw.control.lobsterdex.v1";
const FAMILIARITY_KEY = "openclaw.control.lobsterpet.familiarity.v1";
const LOBSTERDEX_CHANGED_EVENT = "openclaw:lobsterdex-changed";

type LobsterdexEntry = {
  firstSeenAt: number | null;
  name: string | null;
  shinySeenAt: number | null;
};

type PersistedDex = Record<string, { firstSeenAt?: number; name?: string; shinySeenAt?: number }>;

function readDex(): Map<string, LobsterdexEntry> {
  try {
    const raw = getSafeLocalStorage()?.getItem(LOBSTERDEX_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    const entries = new Map<string, LobsterdexEntry>();
    if (Array.isArray(parsed)) {
      for (const value of parsed) {
        if (typeof value === "string" && value) {
          entries.set(value, { firstSeenAt: null, name: null, shinySeenAt: null });
        }
      }
      return entries;
    }
    if (parsed && typeof parsed === "object") {
      for (const [id, value] of Object.entries(parsed as PersistedDex)) {
        if (!id) {
          continue;
        }
        entries.set(id, {
          firstSeenAt: typeof value?.firstSeenAt === "number" ? value.firstSeenAt : null,
          name: typeof value?.name === "string" && value.name ? value.name : null,
          shinySeenAt: typeof value?.shinySeenAt === "number" ? value.shinySeenAt : null,
        });
      }
    }
    return entries;
  } catch {
    return new Map();
  }
}

function writeDex(entries: Map<string, LobsterdexEntry>): void {
  const persisted: PersistedDex = {};
  for (const [id, entry] of [...entries.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    persisted[id] = {
      ...(entry.firstSeenAt !== null ? { firstSeenAt: entry.firstSeenAt } : {}),
      ...(entry.name !== null ? { name: entry.name } : {}),
      ...(entry.shinySeenAt !== null ? { shinySeenAt: entry.shinySeenAt } : {}),
    };
  }
  const storage = getSafeLocalStorage();
  if (storage) {
    storage.setItem(LOBSTERDEX_KEY, JSON.stringify(persisted));
    window.dispatchEvent(new Event(LOBSTERDEX_CHANGED_EVENT));
  }
}

export function getLobsterdex(): ReadonlySet<string> {
  return new Set(readDex().keys());
}

export function getLobsterdexEntries(): ReadonlyMap<string, LobsterdexEntry> {
  return readDex();
}

export function subscribeLobsterdex(callback: () => void): () => void {
  const onChange = () => callback();
  const onStorage = (event: StorageEvent) => {
    if (
      event.storageArea === getSafeLocalStorage() &&
      (event.key === LOBSTERDEX_KEY || event.key === null)
    ) {
      callback();
    }
  };
  const stopChange = listen(window, LOBSTERDEX_CHANGED_EVENT, onChange);
  const stopStorage = listen(window, "storage", onStorage);
  return () => {
    stopChange();
    stopStorage();
  };
}

export function recordLobsterVisit(
  paletteId: string,
  details: { name?: string; shiny?: boolean } = {},
): void {
  try {
    const entries = readDex();
    const existing = entries.get(paletteId);
    if (existing) {
      const shinyNews = details.shiny === true && existing.shinySeenAt === null;
      if (existing.firstSeenAt !== null && existing.name !== null && !shinyNews) {
        return;
      }
    }
    entries.set(paletteId, {
      firstSeenAt: existing?.firstSeenAt ?? Date.now(),
      name: existing?.name ?? details.name ?? null,
      shinySeenAt: existing?.shinySeenAt ?? (details.shiny === true ? Date.now() : null),
    });
    writeDex(entries);
  } catch {}
}

type LobsterFamiliarityTier = "shy" | "regular" | "friend";

export type LobsterFamiliarity = ReturnType<typeof getLobsterFamiliarity>;

export const LOBSTER_FAMILIARITY_TUNING = {
  shy: { stayMul: 0.6, firstDelayMul: 1.3, gapMul: 1 },
  regular: { stayMul: 1, firstDelayMul: 1, gapMul: 1 },
  friend: { stayMul: 1.6, firstDelayMul: 0.7, gapMul: 0.8 },
  waryGapMul: 1.7,
} as const;

function readFamiliarityCounters(): { visits: number; shoos: number } {
  try {
    const raw = getSafeLocalStorage()?.getItem(FAMILIARITY_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    const visits = typeof record.visits === "number" && record.visits >= 0 ? record.visits : 0;
    const shoos = typeof record.shoos === "number" && record.shoos >= 0 ? record.shoos : 0;
    return { visits, shoos };
  } catch {
    return { visits: 0, shoos: 0 };
  }
}

function writeFamiliarityCounters(counters: { visits: number; shoos: number }): void {
  try {
    getSafeLocalStorage()?.setItem(FAMILIARITY_KEY, JSON.stringify(counters));
  } catch {}
}

export function recordLobsterArrivalStats(): void {
  const counters = readFamiliarityCounters();
  writeFamiliarityCounters({ ...counters, visits: counters.visits + 1 });
}

export function recordLobsterShoo(): void {
  const counters = readFamiliarityCounters();
  writeFamiliarityCounters({ ...counters, shoos: counters.shoos + 1 });
}

export function getLobsterFamiliarity() {
  const { visits, shoos } = readFamiliarityCounters();
  const tier: LobsterFamiliarityTier = visits < 3 ? "shy" : visits < 15 ? "regular" : "friend";
  const wary = shoos >= 3 && shoos > visits * 0.3;
  return { tier, wary, visits, shoos };
}

const HONORIFICS: Array<[number, string]> = [
  [250, "Elder"],
  [100, "Captain"],
  [50, "Sir"],
];

export function lobsterHonorific(visits: number): string | null {
  return HONORIFICS.find(([threshold]) => visits >= threshold)?.[1] ?? null;
}

const ANNIVERSARY_MIN_ELAPSED_MS = 300 * 24 * 60 * 60 * 1000;

export function isLobsterFirstVisitAnniversary(firstSeenAt: number | null, now: Date): boolean {
  if (firstSeenAt === null || now.getTime() - firstSeenAt < ANNIVERSARY_MIN_ELAPSED_MS) {
    return false;
  }
  const first = new Date(firstSeenAt);
  return first.getMonth() === now.getMonth() && first.getDate() === now.getDate();
}
