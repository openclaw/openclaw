import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { carriesCompactionSummaryUsage } from "../sessions/compaction-attempt-receipt.js";

type Charge = { supersedes: string | undefined; time: number | undefined };

export function isCompactionChargeRecord(record: Record<string, unknown>): boolean {
  return record.compactionCharge === true || carriesCompactionSummaryUsage(record);
}

export function readEntryTime(record: Record<string, unknown>): number | undefined {
  const time = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
  return Number.isNaN(time) ? undefined : time;
}

export class CompactionChargeTimes<K> {
  readonly #charges = new Map<string, Charge>();
  readonly #ids = new Map<K, string>();
  readonly #roots = new Map<string, number | null>();

  add(key: K, entry: Record<string, unknown>, time: number | undefined): void {
    const id = readNonBlankString(entry.id);
    if (!id) {
      return;
    }
    this.#charges.set(id, { supersedes: readNonBlankString(entry.supersedesEntryId), time });
    this.#ids.set(key, id);
  }

  chargedAt(key: K): number | undefined {
    const id = this.#ids.get(key);
    const supersedes = id === undefined ? undefined : this.#charges.get(id)?.supersedes;
    if (id === undefined || supersedes === undefined || !this.#charges.has(supersedes)) {
      return undefined;
    }
    return this.#root(id) ?? undefined;
  }

  #root(start: string): number | null {
    const path: string[] = [];
    const onPath = new Set<string>();
    let id = start;
    let root: number | null;
    for (;;) {
      const known = this.#roots.get(id);
      if (known !== undefined) {
        root = known;
        break;
      }
      const charge = this.#charges.get(id);
      if (!charge || onPath.has(id)) {
        root = null;
        break;
      }
      path.push(id);
      onPath.add(id);
      if (charge.supersedes === undefined || !this.#charges.has(charge.supersedes)) {
        root = charge.time ?? null;
        break;
      }
      id = charge.supersedes;
    }
    for (const visited of path) {
      this.#roots.set(visited, root);
    }
    return root;
  }
}

export function collectCompactionChargeTimes<T extends Record<string, unknown>>(
  records: readonly T[],
  timeOf: (record: T) => number | undefined,
): CompactionChargeTimes<T> {
  const charges = new CompactionChargeTimes<T>();
  for (const record of records) {
    if (isCompactionChargeRecord(record)) {
      charges.add(record, record, timeOf(record));
    }
  }
  return charges;
}
