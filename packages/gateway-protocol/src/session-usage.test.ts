import { expect, test } from "vitest";
import { validateSessionsUsageParams } from "./index.js";

test("sessions.usage accepts time zones and opaque creator selectors", () => {
  for (const params of [
    { mode: "specific", timeZone: "Europe/Vienna" },
    { mode: "specific", utcOffset: "UTC+2" },
    { creatorKey: '["profile","person"]' },
    { projection: "overview", creatorModel: { provider: null, model: "example" } },
    { projection: "overview", creatorModel: { provider: "fixture", model: null } },
    { projection: "overview", creatorModel: { provider: null, model: null } },
    { projection: "overview", creatorModel: { provider: "fixture" } },
    { projection: "overview", creatorModel: { model: "example" } },
    { projection: "activity", creatorKey: '["profile","person"]' },
    {
      projection: "overview",
      offset: 50,
      query: "model:example",
      creatorModel: { provider: "fixture", model: "example" },
      selectedDays: ["2026-10-11"],
      selectedHours: [0, 23],
      selectedSessions: ["agent:main:example"],
      sort: "tokens",
      sortDirection: "asc",
    },
  ]) {
    expect(validateSessionsUsageParams(params)).toBe(true);
  }
  for (const params of [
    { mode: "specific", timeZone: "" },
    { mode: "specific", timeZone: 2 },
    { creatorKey: "" },
    { creatorKey: 2 },
    { creatorModel: null },
    { creatorModel: {} },
    { creatorModel: { model: "" } },
    { creatorModel: { provider: 5, model: null } },
    { creatorModel: { provider: null, model: null, other: true } },
    { projection: "unknown" },
    { offset: -1 },
    { selectedHours: [24] },
    { selectedHours: [1.5] },
    { sort: "unknown" },
  ]) {
    expect(validateSessionsUsageParams(params)).toBe(false);
  }
});
