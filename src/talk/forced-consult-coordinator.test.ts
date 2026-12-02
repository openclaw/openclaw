import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRealtimeVoiceForcedConsultCoordinator as createCoordinator } from "./forced-consult-coordinator.js";

let coordinator: ReturnType<typeof createCoordinator>;
const question = "check status";
const prepare = (text = question, id = "forced-1") => coordinator.prepare(text, { id })!;
function schedule(text = question, id = "forced-1") {
  const handle = prepare(text, id);
  const run = vi.fn();
  coordinator.schedule(handle, 200, run);
  return { handle, run };
}
beforeEach(() => {
  vi.useFakeTimers();
  coordinator = createCoordinator();
});
afterEach(() => {
  vi.useRealTimers();
});

it("lets a native consult cancel a pending forced consult", () => {
  const { handle, run } = schedule();
  expect(handle).toBeDefined();
  expect(coordinator.recordNativeConsult({ question }, "native-call")).toMatchObject({
    kind: "pending",
    handle: { id: "forced-1" },
  });
  vi.advanceTimersByTime(250);
  expect(run).not.toHaveBeenCalled();
  expect(coordinator.hasRecent(question)).toBe(true);
  vi.advanceTimersByTime(2_001);
  expect(coordinator.hasRecent(question)).toBe(false);
});

it.each([false, true])("dedupes cancellation after delivery=%s", (delivered) => {
  const handle = prepare();
  coordinator.markStarted(handle);
  if (delivered) {
    coordinator.markDelivered(handle);
  }
  coordinator.markCancelled(handle);
  expect(coordinator.isCancelled(handle)).toBe(!delivered);
  expect(coordinator.recordNativeConsult({ question }, "native-call")).toMatchObject({
    kind: "already_delivered",
    handle: { id: "forced-1" },
  });
  expect(coordinator.nativeCallIds(handle)).toEqual(["native-call"]);
  if (!delivered) {
    vi.advanceTimersByTime(2_001);
    expect(coordinator.isCancelled(handle)).toBe(false);
    expect(coordinator.recordNativeConsult({ question })).toMatchObject({ kind: "none" });
  }
});

it("tracks native-first consults during the dedupe window", () => {
  expect(coordinator.recordNativeConsult({ question })).toMatchObject({ kind: "none", question });
  expect(coordinator.hasRecentNativeConsult(question)).toBe(true);
  expect(coordinator.hasRecentNativeConsult("restart server")).toBe(false);
  vi.advanceTimersByTime(2_001);
  expect(coordinator.hasRecentNativeConsult(question)).toBe(false);
});

it("can treat native consults without a readable question as recent", () => {
  coordinator.recordNativeConsult({ prompt: "   " });
  expect(coordinator.hasRecentNativeConsult(question)).toBe(false);
  expect(coordinator.hasRecentNativeConsult(question, { allowUnknownQuestion: true })).toBe(true);
});

it.each(["clear", "clearPending"] as const)("%s cancels pending timers", (method) => {
  const active = prepare("active question", "active");
  coordinator.markStarted(active);
  const { run } = schedule();
  coordinator[method]();
  vi.advanceTimersByTime(250);
  expect(run).not.toHaveBeenCalled();
  expect(coordinator.hasRecent(question)).toBe(false);
  expect(coordinator.hasRecent("active question")).toBe(method === "clearPending");
});

it("matches remembered question aliases", () => {
  const handle = prepare("check server status");
  coordinator.rememberQuestion(handle, "Please inspect the server health");
  expect(coordinator.findRecent("inspect server health")).toEqual(handle);
  expect(coordinator.hasRecent("check server status")).toBe(true);
});

it("consumes the only pending handle while delivered handles are retained", () => {
  const delivered = prepare("delivered question", "delivered");
  coordinator.markStarted(delivered);
  coordinator.markDelivered(delivered);
  const pending = prepare("pending question", "pending");
  expect(coordinator.consumePending()).toEqual(pending);
});

it("clears an existing timer when an explicit handle id is reused", () => {
  const stale = schedule("first question", "call-1");
  const current = schedule("second question", "call-1");
  vi.advanceTimersByTime(250);
  expect(stale.run).not.toHaveBeenCalled();
  expect(current.run).toHaveBeenCalledWith(current.handle);
});

const reworded = { question: "What does the forecast say?" };

it("starts the scheduled consult for a reworded call of the same utterance and lets it ride", () => {
  const { handle, run } = schedule();
  run.mockImplementation(() => coordinator.markStarted(handle));
  const record = () => coordinator.recordNativeConsult(reworded, "call", { sameUtterance: handle });
  expect(record()).toMatchObject({ kind: "in_flight", handle: { id: "forced-1" } });
  expect(coordinator.hasRidingNativeCall(handle)).toBe(true);
  vi.advanceTimersByTime(250);
  expect(run).toHaveBeenCalledTimes(1);
  expect(coordinator.nativeCallIds(handle)).toEqual(["call"]);
  // The model's wording is not the person's: a transcript with it still gets its own consult.
  expect(coordinator.hasRecentNativeConsult(reworded.question)).toBe(false);
  expect(coordinator.hasRecent(reworded.question)).toBe(false);
  // A replayed call stays with its consult, whatever the caller's evidence says by then.
  expect(coordinator.recordNativeConsult(reworded, "call")).toMatchObject({ kind: "in_flight" });
  expect(coordinator.releaseRidingNativeCall(handle, "call")).toBe(true);
  expect(coordinator.nativeCallIds(handle)).toEqual([]);
  expect(coordinator.hasRidingNativeCall(handle)).toBe(false);
  coordinator.markDelivered(handle);
  expect(record()).toMatchObject({ kind: "none" });
});

type Scheduled = ReturnType<typeof schedule>;
const startWhenRun = ({ handle, run }: Scheduled) =>
  run.mockImplementation(() => coordinator.markStarted(handle));

it.each([
  ["the caller has no evidence", false, startWhenRun],
  ["the consult already started", true, ({ handle }: Scheduled) => coordinator.markStarted(handle)],
  ["the consult was delivered", true, ({ handle }: Scheduled) => coordinator.markDelivered(handle)],
  ["the consult was cancelled", true, ({ handle }: Scheduled) => coordinator.markCancelled(handle)],
  [
    "the consult's delay is over",
    true,
    (scheduled: Scheduled) => {
      vi.advanceTimersByTime(250);
      startWhenRun(scheduled);
    },
  ],
  [
    "the consult is gone",
    true,
    () => {
      coordinator.clear();
      startWhenRun(schedule());
    },
  ],
] as const)("runs a reworded call as its own consult when %s", (_case, evidence, before) => {
  const scheduled = schedule();
  before(scheduled);
  const sameUtterance = evidence ? scheduled.handle : undefined;
  expect(coordinator.recordNativeConsult(reworded, "call", { sameUtterance })).toMatchObject({
    kind: "none",
  });
  expect(coordinator.hasRecentNativeConsult(reworded.question)).toBe(true);
});

it("leaves a scheduled consult that does not start waiting and runs the reworded call on its own", () => {
  const { handle, run } = schedule();
  expect(
    coordinator.recordNativeConsult(reworded, "call", { sameUtterance: handle }),
  ).toMatchObject({ kind: "none" });
  expect(coordinator.nativeCallIds(handle)).toEqual([]);
  vi.advanceTimersByTime(250);
  expect(run).toHaveBeenCalledTimes(2);
});

it("lets a call without a readable question ride as well", () => {
  const scheduled = schedule();
  startWhenRun(scheduled);
  expect(
    coordinator.recordNativeConsult({}, "call", { sameUtterance: scheduled.handle }),
  ).toMatchObject({ kind: "in_flight" });
});

it("keeps a call in the person's own words on the existing path", () => {
  const { handle, run } = schedule();
  expect(
    coordinator.recordNativeConsult({ question }, "call", { sameUtterance: handle }),
  ).toMatchObject({ kind: "pending" });
  expect(run).not.toHaveBeenCalled();
  // Cancelling such a call still cancels its consult.
  expect(coordinator.hasRidingNativeCall(handle)).toBe(false);
  expect(coordinator.releaseRidingNativeCall(handle, "call")).toBe(false);
});
