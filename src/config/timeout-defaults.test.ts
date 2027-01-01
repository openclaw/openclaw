import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "./runtime-snapshot.js";
import { resolveTimeoutMs, resolveTimeoutSeconds } from "./timeout-defaults.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import { OpenClawSchemaShape } from "./zod-schema.root-shape.js";

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

it("resolves only the selected operation and follows the current published snapshot", () => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", '{"session-title":12000}');
  const read = () => resolveTimeoutMs("session-title", 15_000);
  expect(read()).toBe(12_000);
  setRuntimeConfigSnapshot({ timeouts: { "session-title": 55_000 } });
  expect(read()).toBe(55_000);
  expect(resolveTimeoutMs("provider.discovery", 5_000)).toBe(5_000);
  expect(resolveTimeoutMs("session-title", 15_000, {})).toBe(12_000);
  const env = { OPENCLAW_TIMEOUTS: '{"session-title":9000}' };
  expect(resolveTimeoutMs("session-title", 15_000, {}, env)).toBe(9_000);
  expect(
    resolveTimeoutMs("session-title", 15_000, { timeouts: { "session-title": 777 } }, env),
  ).toBe(777);
  setRuntimeConfigSnapshot({ timeouts: { "session-title": 1_001 } });
  expect(read()).toBe(1_001);
  expect(resolveTimeoutSeconds("session-title", 15)).toBe(2);
  clearRuntimeConfigSnapshot();
  expect(read()).toBe(12_000);
  vi.stubEnv("OPENCLAW_TIMEOUTS", "not json");
  expect(read()).toBe(15_000);
  vi.stubEnv("OPENCLAW_TIMEOUTS", '{"session-title":0,"other":99999999999}');
  expect(read()).toBe(15_000);
  expect(resolveTimeoutMs("other", 500)).toBe(500);
});

it("accepts only positive whole milliseconds for the user CLI slot wait", () => {
  const schema = OpenClawSchemaShape.timeouts;
  const timeouts = { "agent.cli-session-slot-user": 3_500 };
  expect(schema.parse(timeouts)).toEqual(timeouts);
  for (const value of [0, -1, 1.5]) {
    expect(schema.safeParse({ "agent.cli-session-slot-user": value }).success).toBe(false);
  }
});

it("rejects invalid durations and malformed names without changing omitted defaults", () => {
  type Timeouts = OpenClawConfig["timeouts"];
  expectTypeOf<Timeouts>().toEqualTypeOf<Record<string, number> | undefined>();
  expectTypeOf<NonNullable<Timeouts>[string]>().toEqualTypeOf<number>();
  expectTypeOf<number>().not.toExtend<Timeouts>();

  const schema = OpenClawSchemaShape.timeouts;
  expect(schema.parse(undefined)).toBeUndefined();
  for (const input of [null, 1000, "5000", []]) {
    expect(schema.safeParse(input).success).toBe(false);
  }
  expect(schema.parse({ "session-title": 1, "plugin.example.download": 2_147_000_000 })).toEqual({
    "session-title": 1,
    "plugin.example.download": 2_147_000_000,
  });
  for (const value of [null, 0, -1, 0.5, 2_147_000_001, "5000"]) {
    expect(schema.safeParse({ "session-title": value }).success).toBe(false);
  }
  for (const key of ["", "a..b", "*", "__proto__", "not a name"]) {
    expect(schema.safeParse({ [key]: 1000 }).success).toBe(false);
  }
});
