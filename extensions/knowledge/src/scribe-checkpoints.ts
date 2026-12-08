/** Scribe checkpoints: per-source progress kept in plugin state, outside the vault and its page budget. */
import { createHash } from "node:crypto";
import type { Static } from "typebox";
import type {
  ScribeCheckpointInput,
  ScribeCheckpointOutput,
} from "./scribe-checkpoint-contract.js";

type Input = Static<typeof ScribeCheckpointInput>;
type Output = Static<typeof ScribeCheckpointOutput>;
type State = Record<string, string | number | boolean>;
export type ScribeCheckpointValue = { state: State; updatedAt: number; expiresAt?: number };

/** The slice of a retained plugin-state keyed store these checkpoints use. */
export type ScribeCheckpointStore = {
  register(key: string, value: ScribeCheckpointValue): Promise<void>;
  lookupMany(
    keys: readonly string[],
  ): Promise<
    Array<{ ok: true; value: ScribeCheckpointValue | undefined } | { ok: false; error: Error }>
  >;
  entriesInKeyRange(range: {
    keyStartInclusive: string;
    keyEndExclusive: string;
    limit: number;
  }): Promise<{ key: string; value: ScribeCheckpointValue }[]>;
  delete(key: string): Promise<boolean>;
};

export const SCRIBE_CHECKPOINT_NAMESPACE = "scribe-checkpoints";
const DEFAULT_LIMIT = 200;
// Above every character a checkpoint key may contain, so `prefix + END` bounds a prefix read.
const END = "~";

/** Store keys of one vault, agent and scope, then scribe; keys sort as the scribe wrote them. */
export function checkpointKeys(owner: { vaultId: string; agentId: string; scope: string }) {
  const base = createHash("sha256")
    .update(JSON.stringify([owner.vaultId, owner.agentId, owner.scope]))
    .digest("hex")
    .slice(0, 32);
  return (scribe: string, key = "") => `${base}|${scribe}|${key}`;
}

// Midnight UTC after the given date, so an entry lasts through the day it names.
const endOfDay = (date: string) => Date.parse(`${date}T00:00:00Z`) + 86_400_000;

export async function scribeCheckpoint(
  store: ScribeCheckpointStore,
  keyOf: ReturnType<typeof checkpointKeys>,
  input: Input,
  now = Date.now(),
): Promise<Output> {
  const base = keyOf(input.scribe);
  if (input.operation === "record") {
    let recorded = 0;
    const expired: string[] = [];
    for (const entry of input.entries) {
      const expiresAt = entry.expiresAt ? endOfDay(entry.expiresAt) : undefined;
      if (expiresAt !== undefined && expiresAt <= now) {
        expired.push(keyOf(input.scribe, entry.key));
        continue;
      }
      await store.register(keyOf(input.scribe, entry.key), {
        state: entry.state,
        updatedAt: now,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
      recorded++;
    }
    await Promise.all(expired.map((key) => store.delete(key)));
    return { recorded, ...(expired.length ? { removed: expired.length } : {}) };
  }
  if (input.operation === "remove") {
    const removed = await Promise.all(
      input.keys.map((key) => store.delete(keyOf(input.scribe, key))),
    );
    return { removed: removed.filter(Boolean).length };
  }
  const show = (key: string, value: ScribeCheckpointValue) => ({
    key: key.slice(base.length),
    state: value.state,
    updatedAt: new Date(value.updatedAt).toISOString(),
    ...(value.expiresAt !== undefined
      ? { expiresAt: new Date(value.expiresAt - 86_400_000).toISOString().slice(0, 10) }
      : {}),
  });
  if (input.keys) {
    const keys = input.keys.map((key) => keyOf(input.scribe, key));
    const found = await store.lookupMany(keys);
    const entries: NonNullable<Output["entries"]> = [];
    found.forEach((result, n) => {
      if (!result.ok) {
        throw result.error;
      }
      if (result.value && (result.value.expiresAt ?? Infinity) > now) {
        entries.push(show(keys[n]!, result.value));
      }
    });
    return { entries };
  }
  const prefix = base + (input.prefix ?? "");
  const after = input.after === undefined ? undefined : base + input.after;
  const limit = input.limit ?? DEFAULT_LIMIT;
  const entries: Output["entries"] = [];
  const expired: string[] = [];
  let start = after && after > prefix ? after : prefix;
  if (start >= prefix + END) {
    return { entries: [] };
  }
  let skip = after;
  let next: string | undefined;
  // Expired rows are dropped as they are met, so a page can take more than one range read. A
  // full page reads on until one more live row proves a next page, or the range ends.
  for (;;) {
    const rows = await store.entriesInKeyRange({
      keyStartInclusive: start,
      keyEndExclusive: prefix + END,
      // The skipped boundary row, a full page and one more that proves a next page.
      limit: limit + 2,
    });
    for (const row of rows) {
      if (row.key === skip) {
        continue;
      }
      if (row.value.expiresAt !== undefined && row.value.expiresAt <= now) {
        expired.push(row.key);
        continue;
      }
      if (entries.length === limit) {
        next = entries.at(-1)?.key;
        break;
      }
      entries.push(show(row.key, row.value));
    }
    if (next !== undefined || rows.length < limit + 2) {
      break;
    }
    start = skip = rows.at(-1)!.key;
  }
  await Promise.all(expired.map((key) => store.delete(key)));
  return { entries, ...(next !== undefined ? { next } : {}) };
}
