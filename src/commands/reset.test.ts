import { confirm, select } from "@clack/prompts";
import { beforeEach, expect, it, vi } from "vitest";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import * as cleanup from "./cleanup-command.test-support.js";
import { resetCommand } from "./reset.js";

vi.mock("@clack/prompts", () => ({
  cancel: vi.fn(),
  confirm: vi.fn(),
  select: vi.fn(),
  isCancel: vi.fn(),
}));

const stdin = createCliTtyMock([process.stdin]);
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
  stdin.set(false);
  return () => stdin.restore();
});

it.each([
  { options: { dryRun: true }, preview: "reset --scope config --dry-run" },
  { options: { scope: "full" as const }, preview: "reset --scope full --dry-run" },
])(
  "gives a safe preview instead of prompting without a terminal for $options",
  async ({ options, preview }) => {
    await expect(resetCommand(runtime, options)).rejects.toMatchObject({
      name: "ExitError",
      code: 1,
    });
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(preview));
    expect(select).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(cleanup.gatewayService.stop).not.toHaveBeenCalled();
    expect(cleanup.removeStateAndLinkedPaths).not.toHaveBeenCalled();
  },
);

it("previews config removal without confirmation", async () => {
  await resetCommand(runtime, { scope: "config", dryRun: true });

  expect(confirm).not.toHaveBeenCalled();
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
  stdin.set(true);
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
});
