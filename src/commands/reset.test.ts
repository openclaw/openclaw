import { confirm } from "@clack/prompts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as cleanup from "./cleanup-command.test-support.js";
import { resetCommand } from "./reset.js";

vi.mock("@clack/prompts", () => ({ cancel: vi.fn(), confirm: vi.fn(), isCancel: vi.fn() }));

const runtime = cleanup.createCleanupCommandRuntime();
const run = (scope: Parameters<typeof resetCommand>[1]["scope"] = "full", dryRun = false) =>
  resetCommand(runtime, { scope, yes: true, nonInteractive: true, dryRun });
const expectIncomplete = async (scope?: Parameters<typeof resetCommand>[1]["scope"]) => {
  await expect(run(scope)).rejects.toMatchObject({ name: "ExitError", code: 1 });
  expect(cleanup.cleanupCommandLogMessages(runtime).join("\n")).not.toMatch(/^Next:/m);
};

beforeEach(() => {
  cleanup.resetCleanupCommandMocks();
  cleanup.silenceCleanupCommandRuntime(runtime);
});

afterEach(() => vi.unstubAllEnvs());

it.each([
  [undefined, undefined, "openclaw setup"],
  ["work", undefined, "openclaw --profile work setup"],
  [undefined, "fixture", "openclaw --container fixture setup"],
  ["work", "fixture", "openclaw --container fixture setup"],
])(
  "explains config-only reset with profile %s and container %s",
  async (profile, container, command) => {
    vi.stubEnv("OPENCLAW_PROFILE", profile);
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", container);

    await run("config");

    expect(cleanup.cleanupCommandLogMessages(runtime)).toContain(
      `Config-only reset does not stop a running Gateway or clear its loaded settings. Stop it, then run ${command} to set up again.`,
    );
    expect(cleanup.gatewayService.stop).not.toHaveBeenCalled();
  },
);

it("previews config removal without confirmation", async () => {
  await resetCommand(runtime, { scope: "config", dryRun: true });

  expect(confirm).not.toHaveBeenCalled();
  expect(cleanup.cleanupCommandLogMessages(runtime).join("\n")).not.toContain("loaded settings");
  expect(cleanup.removePath).toHaveBeenCalledWith(expect.any(String), runtime, {
    configFile: true,
    dryRun: true,
  });
});

it("previews a full reset without confirmation", async () => {
  await resetCommand(runtime, { scope: "full", dryRun: true });

  expect(confirm).not.toHaveBeenCalled();
  expect(cleanup.cleanupCommandLogMessages(runtime)).toContain("[dry-run] stop gateway service");
});

it("keeps the config when reset confirmation is declined", async () => {
  vi.mocked(confirm).mockResolvedValueOnce(false);
  await expect(resetCommand(runtime, { scope: "config", dryRun: false })).rejects.toMatchObject({
    name: "ExitError",
    code: 0,
  });
  expect(confirm).toHaveBeenCalledOnce();
  expect(cleanup.removePath).not.toHaveBeenCalled();
});

it.each(["isLoaded", "stop"] as const)(
  "preserves user data when gateway %s fails",
  async (method) => {
    cleanup.gatewayService[method].mockRejectedValue(new Error(`${method} failed`));

    await expect(run()).rejects.toMatchObject({ name: "ExitError", code: 1 });

    expect(cleanup.removeStateAndLinkedPaths).not.toHaveBeenCalled();
    expect(cleanup.removeWorkspaceDirs).not.toHaveBeenCalled();
  },
);

it("stops the managed Gateway before loading the destructive cleanup plan", async () => {
  cleanup.gatewayService.stop.mockImplementation(async () => {
    expect(cleanup.resolveCleanupPlanForRemoval).not.toHaveBeenCalled();
  });

  await run();

  expect(cleanup.resolveCleanupPlanForRemoval).toHaveBeenCalledOnce();
});

it.each([
  ["config+creds+sessions", true],
  ["config", false],
] as const)("recommends backup for %s: %s", async (scope, expected) => {
  await run(scope, true);
  const logs = cleanup.cleanupCommandLogMessages(runtime);
  expect(logs.some((message) => message.includes("openclaw backup create"))).toBe(expected);
});

it.each([
  ["state", cleanup.removeStateAndLinkedPaths, false],
  ["workspace", cleanup.removeWorkspaceDirs, ["/tmp/.openclaw/workspace"]],
] as const)("reports incomplete full reset when %s cleanup fails", async (kind, remove, result) => {
  remove.mockResolvedValueOnce(result);
  await expectIncomplete();
  if (kind === "state") {
    expect(cleanup.removeWorkspaceDirs.mock.lastCall?.[2]).toMatchObject({
      dryRun: false,
      removeStateRows: true,
    });
  }
});

it("reports a failed config-only removal", async () => {
  cleanup.removePath.mockResolvedValueOnce({ ok: false });
  await expectIncomplete("config");

  expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("retry reset"));
  expect(cleanup.cleanupCommandLogMessages(runtime).join("\n")).not.toContain("loaded settings");
});
