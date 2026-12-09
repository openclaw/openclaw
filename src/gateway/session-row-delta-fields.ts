import { hash } from "node:crypto";
import { memoizeFrozenPlainDataProjection } from "../shared/immutable-data.js";

export type SessionRowDeltaFields = ReadonlyMap<string, number | boolean | null | bigint>;

type SessionRowDelta = {
  patch: { set: Record<string, unknown>; remove: string[] };
  encoding?: {
    suffix: string;
    utf8Bytes: number;
    headers: Map<string, string>;
  };
};

const preparedRows = new WeakMap<object, SessionRowDeltaFields>();
const publicationSamples = new WeakMap<object, WeakRef<Record<string, unknown>>>();

/** Keep JSON's omission/null semantics while ignoring nested object key order. */
function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : item,
  );
}

function hashJson(encoded: string | undefined): bigint | undefined {
  if (encoded === undefined) {
    return undefined;
  }
  // Nine ASCII characters plus a leading sentinel fit in 64 bits. Build the
  // first seven in an exact JS number, then append the remaining fourteen bits.
  // Negative integers retain no text and cannot collide with unsigned SHA fingerprints.
  if (encoded.length <= 9) {
    let packed = 1;
    let tail = 0;
    for (let i = 0; i < encoded.length; i++) {
      const code = encoded.charCodeAt(i);
      if (code > 127) {
        packed = 0;
        break;
      }
      if (i < 7) {
        packed = packed * 128 + code;
      } else {
        tail = tail * 128 + code;
      }
    }
    if (packed) {
      return encoded.length <= 7
        ? -BigInt(packed)
        : -((BigInt(packed) << BigInt(7 * (encoded.length - 7))) | BigInt(tail));
    }
  }
  // Accepted: a 64-bit collision can omit a changed field, ~2^-64 per comparison.
  return hash("sha256", encoded, "buffer").readBigUInt64BE();
}

// Frozen field identities survive row clock/revision changes; retain only their hashes.
const fingerprintObject = memoizeFrozenPlainDataProjection((value: object) =>
  hashJson(canonicalJson(value)),
);

/** Presented row identity is immutable; fingerprints retain no row objects or text. */
export function prepareSessionRowDeltaFields(
  row: Record<string, unknown>,
  publicationIdentity?: object,
  immutableSource?: Record<string, unknown>,
): SessionRowDeltaFields {
  const cached = preparedRows.get(row);
  if (cached) {
    return cached;
  }
  const sample =
    immutableSource ??
    (publicationIdentity && publicationSamples.get(publicationIdentity)?.deref());
  const sampleFields =
    (sample && preparedRows.get(sample)) ??
    (immutableSource && prepareSessionRowDeltaFields(immutableSource));
  const fingerprints = new Map<string, number | boolean | null | bigint>();
  for (const field of Object.keys(row)) {
    const value = row[field];
    if (value === null || typeof value === "boolean") {
      fingerprints.set(field, value);
    } else if (typeof value === "number") {
      // JSON treats nonfinite numbers as null and both zero signs identically.
      fingerprints.set(field, Number.isFinite(value) ? value : null);
    } else if (value !== undefined) {
      const valueFingerprint =
        sampleFields && value === sample?.[field]
          ? sampleFields.get(field)
          : typeof value === "object"
            ? fingerprintObject(value)
            : hashJson(JSON.stringify(value));
      if (valueFingerprint !== undefined) {
        fingerprints.set(field, valueFingerprint);
      }
    }
  }
  preparedRows.set(row, fingerprints);
  if (publicationIdentity) {
    publicationSamples.set(publicationIdentity, new WeakRef(row));
  }
  return fingerprints;
}

/** A publication owns patch fields and encoding; identical baselines share both. */
export function createSessionRowDeltaDiffer() {
  const pairs = new WeakMap<
    SessionRowDeltaFields,
    WeakMap<SessionRowDeltaFields, SessionRowDelta>
  >();
  return (
    previous: SessionRowDeltaFields,
    current: SessionRowDeltaFields,
    row: Record<string, unknown>,
  ): SessionRowDelta => {
    let next = pairs.get(previous);
    const cached = next?.get(current);
    if (cached) {
      return cached;
    }
    const set: Record<string, unknown> = {};
    for (const [field, fingerprint] of current) {
      if (previous.get(field) !== fingerprint) {
        Object.defineProperty(set, field, {
          value: row[field],
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    const remove: string[] = [];
    for (const field of previous.keys()) {
      if (!current.has(field)) {
        remove.push(field);
      }
    }
    const delta: SessionRowDelta = { patch: { set, remove } };
    if (!next) {
      next = new WeakMap();
      pairs.set(previous, next);
    }
    next.set(current, delta);
    return delta;
  };
}
