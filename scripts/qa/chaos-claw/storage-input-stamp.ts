import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Stamp } from "./storage-outcome.ts";

export type Interval = { clock: string; lo: number; hi: number };
type Calibration = {
  source: string;
  target: string;
  from: number;
  until: number;
  offsetMin: number;
  offsetMax: number;
  ref: string;
};
export type Capture = {
  attempt: string;
  nodeClock: string;
  calibrations: readonly Calibration[];
  // Return the actual healthy-side immutable digest + locator, never a generated operation label.
  retain: (record: {
    attempt: string;
    kind: string;
    origin: Stamp["origin"];
    native: Interval;
    mapped: Interval;
    calibration?: string;
    follows: readonly string[];
    value: unknown;
  }) => string | undefined;
};
export function observe(
  cap: Capture,
  kind: string,
  origin: Stamp["origin"],
  native: Interval,
  value: unknown,
  follows: readonly string[] = [],
): Stamp | undefined {
  if (
    !native.clock ||
    !Number.isFinite(native.lo) ||
    !Number.isFinite(native.hi) ||
    native.hi < native.lo
  )
    return;
  const fits = cap.calibrations.filter(
    (c) =>
      c.source === native.clock &&
      c.ref &&
      c.target &&
      Number.isFinite(c.from) &&
      Number.isFinite(c.until) &&
      c.from <= native.lo &&
      c.until >= native.hi &&
      Number.isFinite(c.offsetMin) &&
      Number.isFinite(c.offsetMax) &&
      c.offsetMin <= c.offsetMax,
  );
  // No conversion by comparing wall clocks. Multiple calibrations do not license choosing one.
  const c = fits.length === 1 ? fits[0] : undefined;
  const mapped = c
    ? { clock: c.target, lo: native.lo + c.offsetMin, hi: native.hi + c.offsetMax }
    : native;
  if (!Number.isFinite(mapped.lo) || !Number.isFinite(mapped.hi)) return;
  const ref = cap.retain({
    attempt: cap.attempt,
    kind,
    origin,
    native,
    mapped,
    calibration: c?.ref,
    follows,
    value,
  });
  return ref ? { attempt: cap.attempt, origin, ref, ...mapped, follows } : undefined;
}

// The caller supplies its fresh QA artifact directory on the SEPARATE healthy volume.
// Refuse reuse. A failed write/sync/close or a failed packet readback invalidates capture completeness.
export function openInputJournal(
  directory: string,
  attempt: string,
  nodeClock: string,
  calibrations: Capture["calibrations"],
) {
  const name = "storage-input-observations.jsonl",
    fd = openSync(join(directory, name), "wx", 0o600);
  let failed = false,
    closed = false,
    line = 0;
  const capture: Capture = {
    attempt,
    nodeClock,
    calibrations,
    retain(record) {
      if (failed || closed) return;
      try {
        const bytes = Buffer.from(JSON.stringify(record) + "\n");
        if (writeSync(fd, bytes) !== bytes.length) {
          failed = true;
          return;
        }
        line++;
        return `${name}#L${line}:sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      } catch {
        failed = true;
        return;
      }
    },
  };
  return {
    capture,
    name,
    close() {
      if (!closed) {
        closed = true;
        try {
          fsyncSync(fd);
        } catch {
          failed = true;
        }
        try {
          closeSync(fd);
        } catch {
          failed = true;
        }
      }
      return !failed;
    },
  };
}
