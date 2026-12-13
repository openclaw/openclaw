import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "./types.openclaw.js";

const mocks = vi.hoisted(() => ({
  collect: vi.fn(async (): Promise<string[]> => []),
  warn: vi.fn(),
}));

// The comparator owns its own tests; these cases prove which writes reach it.
vi.mock("../commands/doctor/shared/model-billing-route-migration.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../commands/doctor/shared/model-billing-route-migration.js")
  >()),
  collectModelBillingRouteMigrationWarnings: mocks.collect,
}));
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) =>
      Object.assign(actual.createSubsystemLogger(subsystem), { warn: mocks.warn }),
  };
});

const { reportCommittedBillingRouteChanges } = await import("./mutate.billing-route.js");

const base: OpenClawConfig = {
  agents: { defaults: { model: "plan/model-a" }, entries: { main: { workspace: "/work/a" } } },
};

beforeEach(() => {
  mocks.collect.mockReset().mockResolvedValue([]);
  mocks.warn.mockReset();
});

it.each<[string, OpenClawConfig]>([
  ["auth.order", { ...base, auth: { order: { plan: ["plan:manual", "plan:account"] } } }],
  [
    "auth.profiles",
    { ...base, auth: { profiles: { "plan:manual": { provider: "plan", mode: "api_key" } } } },
  ],
  ["a required cloud worker profile", { ...base, cloudWorkers: { requiredProfile: "fixture" } }],
  [
    "an agent model",
    { ...base, agents: { ...base.agents, entries: { main: { model: "metered/m" } } } },
  ],
])("compares billing routes for a write that changes %s", async (_name, after) => {
  mocks.collect.mockResolvedValue(["route moved"]);
  expect(await reportCommittedBillingRouteChanges({ before: base, after })).toEqual([
    "route moved",
  ]);
  expect(mocks.warn).toHaveBeenCalledWith("route moved");
});

it("skips writes that touch no billing input and keeps a failed comparison advisory", async () => {
  const workspace = {
    ...base,
    agents: { ...base.agents, entries: { main: { workspace: "/work/b" } } },
  };
  expect(await reportCommittedBillingRouteChanges({ before: base, after: workspace })).toEqual([]);
  expect(mocks.collect).not.toHaveBeenCalled();

  mocks.collect.mockRejectedValue(new Error("auth store unavailable"));
  const after = { ...base, auth: { order: { plan: ["plan:manual"] } } };
  expect(await reportCommittedBillingRouteChanges({ before: base, after })).toEqual([]);
  expect(mocks.warn).toHaveBeenCalledWith(
    expect.stringContaining("billing route comparison skipped"),
  );
});
