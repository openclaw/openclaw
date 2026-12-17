import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
export function prefValuesEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((value, index) => prefValuesEqual(value, right[index]))
    );
  }
  const leftRecord = asRecord(left);
  const rightRecord = asRecord(right);
  if (leftRecord && rightRecord) {
    const keys = Object.keys(leftRecord);
    return (
      keys.length === Object.keys(rightRecord).length &&
      keys.every(
        (key) =>
          Object.hasOwn(rightRecord, key) && prefValuesEqual(leftRecord[key], rightRecord[key]),
      )
    );
  }
  return left === right;
}

export function retainedPreferenceSuperseded(
  state: "pending" | "confirmed" | undefined,
  value: unknown,
  previous: unknown,
): boolean {
  return state === "confirmed" && !prefValuesEqual(value, previous);
}

export function reconcilePreference(options: {
  ready: boolean;
  appearance: boolean;
  restore: boolean;
  scopeChanged: boolean;
  firstSnapshot: boolean;
  pending: boolean;
  pendingValue?: unknown;
  retained?: { value?: unknown };
  configValue?: unknown;
  value?: unknown;
  hasValue: boolean;
  previous?: unknown;
  hadPrevious: boolean;
  canReset: boolean;
  extract: (value: unknown) => unknown;
}): unknown {
  const o = options;
  if (o.pending || o.retained) {
    if (o.ready && o.appearance && (o.scopeChanged || o.restore)) {
      const local = o.pending ? (o.pendingValue ?? o.configValue ?? null) : o.retained?.value;
      return local === null ? null : o.extract(local);
    }
    return undefined;
  }
  if (o.hasValue) {
    return o.ready &&
      (o.scopeChanged || o.firstSnapshot || o.restore || !prefValuesEqual(o.value, o.previous))
      ? o.value
      : undefined;
  }
  return o.canReset && o.ready && (o.hadPrevious || ((o.scopeChanged || o.restore) && o.appearance))
    ? null
    : undefined;
}
