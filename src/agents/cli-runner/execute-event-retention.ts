//
//
//

export const MAX_TRACKED_TOOL_SUMMARIES = 4096;
export const MAX_TRACKED_TOOL_NAMES = 256;
export const MAX_UNFINISHED_TOOL_CALLS = 1024;
export const MAX_RETAINED_TOOL_ARG_CHARS = 8 * 1024 * 1024;
export const MAX_REDUCED_MESSAGING_ARG_CHARS = 8 * 1024;
export const MAX_SETTLED_MESSAGING_EVIDENCE_CHARS = 8 * 1024 * 1024;
const MAX_REDUCED_MESSAGING_ARG_VALUE_CHARS = 2 * 1024;
const MESSAGING_SETTLEMENT_ARG_KEYS = [
  "final",
  "dryRun",
  "action",
  "channel",
  "target",
  "to",
  "channelId",
  "provider",
  "targets",
] as const;
const MESSAGING_SETTLEMENT_ARG_KEY_SET = new Set<string>(MESSAGING_SETTLEMENT_ARG_KEYS);

function measureToolArgEntryChars(key: string, value: unknown): number {
  try {
    return JSON.stringify({ [key]: value })?.length ?? MAX_REDUCED_MESSAGING_ARG_VALUE_CHARS + 1;
  } catch {
    return MAX_REDUCED_MESSAGING_ARG_VALUE_CHARS + 1;
  }
}

/**
 * Projects the arguments of a message send down to what a bounded holder may
 * keep: every top-level entry small enough to be a routing fact, and none of
 * the bulk.
 *
 * Deliberately NOT a whitelist of known keys. Channel plugins read
 * provider-specific arguments through `extractToolSend`, so naming the keys we
 * understand would silently break the tools we do not. Size is the honest
 * discriminator: a target, an action or a flag is tens of bytes; what makes
 * this holder unbounded is a near-8-MiB message body.
 *
 * What degrades when an entry is reduced is the *evidence* echoed for that send
 * (its text and inline media). What is preserved is every fact the settle path
 * reads to decide whether a real send happened and where it went. Those keys
 * are taken first, so where they sit in the decoded object cannot decide
 * whether many small provider fields spend the allowance before them.
 */
export function reduceMessagingToolArgs(args: Record<string, unknown>): {
  args: Record<string, unknown>;
  chars: number;
  reduced: boolean;
} {
  const retained: Record<string, unknown> = {};
  let budget = 0;
  let reduced = false;
  const entries: Array<[string, unknown]> = [
    ...MESSAGING_SETTLEMENT_ARG_KEYS.filter((key) => Object.hasOwn(args, key)).map(
      (key): [string, unknown] => [key, args[key]],
    ),
    ...Object.entries(args).filter(([key]) => !MESSAGING_SETTLEMENT_ARG_KEY_SET.has(key)),
  ];
  for (const [key, value] of entries) {
    const entryChars = measureToolArgEntryChars(key, value);
    if (
      entryChars > MAX_REDUCED_MESSAGING_ARG_VALUE_CHARS ||
      budget + entryChars > MAX_REDUCED_MESSAGING_ARG_CHARS
    ) {
      reduced = true;
      continue;
    }
    retained[key] = value;
    budget += entryChars;
  }
  return { args: retained, chars: measureToolArgChars(retained), reduced };
}

type OldestFirstKeys = {
  readonly size: number;
  keys(): IterableIterator<string>;
  delete(key: string): boolean;
};

/**
 * Drops oldest-first until `entries` is within `max`. `onEvict` runs before the
 * delete, so a caller can refund whatever accounting the entry charged.
 */
export function evictOldestEntries(
  entries: OldestFirstKeys,
  max: number,
  onEvict?: (key: string) => void,
): void {
  while (entries.size > max) {
    const oldest = entries.keys().next();
    if (oldest.done) {
      return;
    }
    onEvict?.(oldest.value);
    entries.delete(oldest.value);
  }
}

/**
 * The retained size of a decoded tool-argument object, measured the way
 * `cli-output-tool-tracker.ts` measures a start snapshot: the length of the
 * serialized form, which is the length of the stream text it was decoded from.
 */
export function measureToolArgChars(args: Record<string, unknown>): number {
  try {
    return JSON.stringify(args)?.length ?? 0;
  } catch {
    return MAX_RETAINED_TOOL_ARG_CHARS + 1;
  }
}
