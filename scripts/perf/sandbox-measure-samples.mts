import assert from "node:assert/strict";

const groups = { AA: ["A0", "A1"], AB: ["A0", "B"] } as const;
const phases = ["stop", "restart", "warm"] as const;
type Metrics = Record<string, number>;
type Cycle = Record<(typeof phases)[number], Metrics>;
type Arm = "A" | "B";
type Fresh = Cycle & { arm: Arm; label: string; setup: Metrics };
type Persistent = Cycle & { group: keyof typeof groups; slot: "A0" | "A1" | "B" };

function order<const T extends readonly string[]>(pair: number, values: T): readonly T[number][] {
  return pair % 2 ? values : values.toReversed();
}

export function* freshTrials(pairs: number) {
  yield { label: "AA1", arm: "A" as const };
  yield { label: "AA2", arm: "A" as const };
  for (let pair = 1; pair <= pairs; pair++) {
    for (const arm of order(pair, ["A", "B"])) {
      yield { label: arm + pair, arm };
    }
  }
}

/** Reverse the groups and their members together so consecutive pairs balance execution order. */
export function* persistentTrials(pairs: number) {
  for (let pair = 1; pair <= pairs; pair++) {
    for (const group of order(pair, ["AA", "AB"])) {
      for (const [position, slot] of order(pair, groups[group]).entries()) {
        yield { pair, group, position, slot };
      }
    }
  }
}

export function sampleDistribution(samples: number[]) {
  assert(samples.length > 0 && samples.every(Number.isFinite), "Expected finite samples");
  const values = samples.toSorted((a, b) => a - b);
  const center = (values.length - 1) / 2;
  return {
    median: (values[Math.floor(center)]! + values[Math.ceil(center)]!) / 2,
    min: values[0]!,
    p95: values[Math.ceil(0.95 * values.length) - 1]!,
    max: values[values.length - 1]!,
  };
}

function summarize<P extends string>(rows: Record<P, Metrics>[], keys: readonly P[]) {
  const first = rows[0];
  assert(first, "Missing measurement group");
  return Object.fromEntries(
    keys.map((phase) => [
      phase,
      Object.fromEntries(
        Object.keys(first[phase]).map((metric) => {
          const { median, p95 } = sampleDistribution(rows.map((row) => row[phase][metric]!));
          return [metric, { median, p95 }];
        }),
      ),
    ]),
  );
}

export function summarizeFresh(rows: Fresh[]) {
  const arm = (key: Arm) =>
    summarize(
      rows.filter((row) => row.arm === key && !row.label.startsWith("AA")),
      ["setup", ...phases] as const,
    );
  return { A: arm("A"), B: arm("B") };
}

/** The same A0 container contributes independent observations to the control and comparison. */
export function summarizePersistent(rows: Persistent[]) {
  const group = (key: keyof typeof groups) =>
    Object.fromEntries(
      groups[key].map((slot) => [
        slot,
        summarize(
          rows.filter((row) => row.group === key && row.slot === slot),
          phases,
        ),
      ]),
    );
  return { AA: group("AA"), AB: group("AB") };
}
