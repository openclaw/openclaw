import { afterEach, expect, it, vi } from "vitest";
import { main } from "../../scripts/ci-baseline-ratchets.mts";
import * as managed from "../../scripts/lib/managed-child-process.mts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("keeps large database checks apart while two slots drain all checks", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  let releaseDatabase!: () => void;
  const database = new Promise<void>((resolve) => {
    releaseDatabase = resolve;
  });
  let inventoryFinished = false;
  let dialectStartedAfterInventory = false;
  let running = 0;
  let peak = 0;
  const run = vi.spyOn(managed, "runManagedCommand").mockImplementation(async ({ args }) => {
    running += 1;
    peak = Math.max(peak, running);
    if (args?.[0] === "check:database-worker-ratchet") {
      await database;
      inventoryFinished = true;
    } else if (args?.[0] === "check:database-dialect-ratchet") {
      dialectStartedAfterInventory = inventoryFinished;
    } else if (args?.[0] === "plugins:inventory:check") {
      releaseDatabase();
    }
    running -= 1;
    return args?.[0] === "check:env-var-count" ? 17 : 0;
  });

  expect(await main(["--base", "exact-base", "--no-merge-base"])).toBe(1);
  expect(dialectStartedAfterInventory).toBe(true);
  expect(peak).toBe(2);
  expect(running).toBe(0);
  expect(run.mock.calls.map(([command]) => command.args)).toEqual([
    ["check:database-worker-ratchet", "--base", "exact-base", "--no-merge-base"],
    ["check:env-var-count", "--base", "exact-base", "--no-merge-base"],
    ["check:no-blanket-lint-disables"],
    ["check:assertion-safety", "--base", "exact-base", "--no-merge-base"],
    ["check:session-identity-ratchet", "--base", "exact-base", "--no-merge-base"],
    ["check:provider-branching-ratchet", "--base", "exact-base", "--no-merge-base"],
    ["check:runtime-process-lifecycle", "--base", "exact-base", "--no-merge-base"],
    ["check:test-timeout-race-ratchet", "--base", "exact-base", "--no-merge-base"],
    ["check:test-mock-exports", "--base", "exact-base", "--no-merge-base"],
    ["check:test-lines-ratchet", "--base", "exact-base", "--no-merge-base"],
    ["config:docs:check"],
    ["plugins:inventory:check"],
    ["plugin-sdk:check-exports"],
    ["check:database-dialect-ratchet", "--base", "exact-base", "--no-merge-base"],
    ["plugin-sdk:surface:check"],
  ]);
});

it("checks staged lint disables without forwarding comparison-base arguments", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const run = vi.spyOn(managed, "runManagedCommand").mockResolvedValue(0);

  expect(await main(["--staged", "--base", "exact-base"])).toBe(0);
  const args = run.mock.calls.map(([command]) => command.args);
  expect(args).toContainEqual(["check:env-var-count", "--staged", "--base", "exact-base"]);
  expect(args).toContainEqual(["check:no-blanket-lint-disables", "--staged"]);
});

it.each([124, 137])(
  "joins the active sibling and stops admitting checks after exit %s",
  async (exit) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let joined = false;
    const run = vi
      .spyOn(managed, "runManagedCommand")
      .mockImplementation(async ({ args, signal }) => {
        if (args?.[0] === "check:database-worker-ratchet") {
          return exit;
        }
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve());
        });
        joined = true;
        return 143;
      });
    expect(await main(["--base", "exact-base"])).toBe(exit);
    expect(run).toHaveBeenCalledTimes(2);
    expect(joined).toBe(true);
  },
);
