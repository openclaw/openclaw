export type Capacity = "fits" | "refused" | "unknown";
export type Headroom = "comfortable" | "tight" | "shortfall" | "unknown";
export type Step = {
  id: string;
  maxMs: number;
  maxDataBytes: number;
  maxMetadataBytes: number;
  maxBackingBytes: number;
};
export type Sample = {
  attempt: string;
  ref: string;
  volume: string;
  writer: string;
  usable: boolean;
  writable: boolean;
  continuous: boolean;
  observedAt: number;
  data: Capacity;
  metadata: Capacity;
  headroom: Headroom;
  reclaim: boolean | undefined;
  growth: boolean | undefined;
  globalReserveInUse: boolean;
  stalled: boolean;
};
export type Window = {
  attempt: string;
  mode: "control-only" | "pressure";
  now: number;
  cutoff: number;
  maxSampleAge: number;
  safetyMs: number;
  volume: string;
  writer: string;
  healthyControl: boolean;
  externallyArmed: boolean;
  pressureHeld: boolean;
  receiverAccepted: boolean;
  writerWindowComplete: boolean;
  stepsLeft: number;
  budget?: {
    attempt: string;
    sampleRef: string;
    volume: string;
    writer: string;
    reliefReserveRef: string;
    profileAdjustedSpaceRef: string;
    backingHeadroomRef: string;
    remaining: Pick<Step, "maxDataBytes" | "maxMetadataBytes" | "maxBackingBytes">;
  };
};
type Next =
  | { kind: "stop" | "relieve" | "observe" | "hold"; reason: string }
  | { kind: "choices"; from: string; state: string; options: Step[] };

function count(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}

export function observedState(s: Sample) {
  if (
    !s.attempt ||
    !s.ref ||
    s.continuous !== true ||
    s.usable !== true ||
    s.writable !== true ||
    !["comfortable", "tight", "shortfall"].includes(s.headroom) ||
    !["fits", "refused"].includes(s.data) ||
    !["fits", "refused"].includes(s.metadata) ||
    typeof s.stalled !== "boolean" ||
    typeof s.globalReserveInUse !== "boolean" ||
    typeof s.reclaim !== "boolean" ||
    typeof s.growth !== "boolean"
  )
    return;
  return JSON.stringify([
    s.headroom,
    s.metadata,
    s.data,
    s.reclaim,
    s.growth,
    s.stalled,
    s.globalReserveInUse,
  ]);
}

export function pressureChoices(
  w: Window,
  s: Sample,
  options: readonly Step[],
  consumedSamples: ReadonlySet<string>,
): Next {
  const end = (reason: string): Next => ({ kind: w.pressureHeld ? "relieve" : "stop", reason });
  if (w.pressureHeld !== true && w.pressureHeld !== false)
    return { kind: "relieve", reason: "pressure status unknown" };
  if (w.mode !== "pressure") return end("pressure outside this campaign");
  if (w.healthyControl !== true || w.externallyArmed !== true)
    return end("control or controller missing");
  if (!w.attempt || s.attempt !== w.attempt) return end("sample outside this attempt");
  if (
    !w.volume ||
    !w.writer ||
    s.volume !== w.volume ||
    s.writer !== w.writer ||
    !s.usable ||
    !s.writable ||
    !s.ref ||
    !s.continuous
  )
    return end("lost placement or observation");
  if (
    ![s.observedAt, w.now, w.maxSampleAge, w.cutoff, w.safetyMs].every(count) ||
    w.safetyMs === 0 ||
    s.observedAt > w.now ||
    w.now - s.observedAt > w.maxSampleAge ||
    w.cutoff - w.now <= w.safetyMs
  )
    return end("no fresh safe window");
  if (w.writerWindowComplete !== false) return end("measurement ended or unknown");
  const state = observedState(s);
  if (!state) return end("unclassified observation");
  if (s.globalReserveInUse !== false || s.stalled !== false || s.data !== "fits")
    return end("reserve, stall or data risk");
  if (w.receiverAccepted !== false) {
    if (!w.pressureHeld || w.receiverAccepted !== true) return end("no admitted pressure point");
    return {
      kind: "hold",
      reason: "no exploration while the original reply or write is outstanding",
    };
  }
  if (s.metadata !== "fits") return end("early refusal, not the selected write");
  if (s.headroom === "shortfall") {
    return w.pressureHeld
      ? { kind: "hold", reason: "boundary reached; do not add pressure" }
      : end("uncontrolled baseline");
  }
  if (!count(w.stepsLeft) || !w.stepsLeft) return end("step budget reached");
  if (consumedSamples.has(s.ref))
    return { kind: "observe", reason: "fresh independent sample required" };
  const costs = ["maxDataBytes", "maxMetadataBytes", "maxBackingBytes"] as const;
  const b = w.budget;
  if (
    !b ||
    b.attempt !== w.attempt ||
    b.sampleRef !== s.ref ||
    b.volume !== s.volume ||
    b.writer !== s.writer ||
    !b.reliefReserveRef ||
    !b.profileAdjustedSpaceRef ||
    !b.backingHeadroomRef ||
    !b.remaining
  )
    return end("no sample-bound net budget");
  if (
    !costs.every((k) => count(b.remaining[k])) ||
    new Set(options.map((x) => x.id)).size !== options.length
  )
    return end("ambiguous budget or actions");
  const admissible = options.filter(
    (x) =>
      x.id &&
      count(x.maxMs) &&
      x.maxMs > 0 &&
      x.maxMs < w.cutoff - w.now - w.safetyMs &&
      x.maxMetadataBytes > 0 &&
      costs.every((k) => count(x[k]) && x[k] <= b.remaining[k]),
  );
  const near = s.headroom === "tight";
  if (!admissible.length) return end("no safe step");
  const smallest = Math.min(...admissible.map((x) => x.maxMetadataBytes));
  const choices = admissible.filter((x) => !near || x.maxMetadataBytes === smallest);
  return { kind: "choices", from: s.ref, state, options: choices.map((x) => ({ ...x })) };
}
