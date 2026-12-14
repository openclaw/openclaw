import { expect, it } from "vitest";
import { compareAdmissions } from "../../scripts/perf/chat-send-persist-overlap.ts";

const admission = (start: number, end: number) => ({ start, end, queueMs: 2, executionMs: 1 });
const control = {
  bytes: 4096,
  device: "8:1",
  backgroundWrites: 12,
  admissions: [admission(0, 4), admission(5, 16), admission(17, 22)],
};
const verification = {
  ...control,
  admissions: [admission(0, 10), admission(11, 25), admission(25, 30)],
  scan: { start: 10, end: 25, ok: true },
  completedAtSettlement: 3,
};

it("matches only inputs that intersect the scan, not launch or settlement", () => {
  const result = compareAdmissions(control, verification, 3, 4);
  expect(result.overlapIndices).toEqual([1]);
  expect(result.overlap.control.stageMs.p50).toBe(11);
  expect(result.overlap.verification.stageMs.p50).toBe(14);
  expect(result.beforeSettlement.verification.stageMs.count).toBe(3);
});

it("counts a partial overlap even when the input finishes after verification", () => {
  const result = compareAdmissions(
    control,
    {
      ...verification,
      scan: { start: 9, end: 12, ok: true },
      completedAtSettlement: 1,
    },
    3,
    4,
  );
  expect(result.overlapIndices).toEqual([0, 1]);
  expect(result.beforeSettlement.control.stageMs.count).toBe(1);
  expect(result.all.control.stageMs.count).toBe(3);
});

it.each([
  { scan: undefined },
  { scan: { start: 10, end: 25, ok: false } },
  { scan: { start: 30, end: 40, ok: true } },
  { bytes: 8192 },
  { backgroundWrites: 11 },
  { admissions: verification.admissions.slice(1) },
])("rejects an invalid pair: %j", (change) => {
  expect(() => compareAdmissions(control, { ...verification, ...change }, 3, 4)).toThrow();
});
