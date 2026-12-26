import { beforeEach, expect, it, vi } from "vitest";
import {
  checkSharedSandboxWorkspaceRepairPending,
  maybeRepairSharedSandboxWorkspaces,
} from "./doctor-sandbox-workspaces.js";

const mocks = vi.hoisted(() => ({
  inspect: vi.fn(),
  recovery: vi.fn(),
  repair: vi.fn(),
  note: vi.fn(),
  assertOwnerCurrent: vi.fn(),
  ownsMaintenance: false,
}));
vi.mock("../../packages/terminal-core/src/note.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../packages/terminal-core/src/note.js")>()),
  note: mocks.note,
}));
vi.mock("../agents/sandbox/workspace-layout.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/sandbox/workspace-layout.js")>()),
  inspectSharedSandboxWorkspaceRepair: mocks.inspect,
  inspectSharedSandboxWorkspaceFileRecovery: mocks.recovery,
  runSharedSandboxWorkspaceRepair: mocks.repair,
}));
vi.mock("../state/openclaw-state-maintenance-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-state-maintenance-context.js")>()),
  getOpenClawDatabaseMaintenanceScope: () =>
    mocks.ownsMaintenance
      ? { ownsSchemaMaintenance: true, assertOwnerCurrent: mocks.assertOwnerCurrent }
      : undefined,
}));

beforeEach(() => {
  mocks.inspect.mockReset().mockResolvedValue(["/test/sandboxes"]);
  mocks.recovery.mockReset().mockResolvedValue([]);
  mocks.repair.mockReset().mockResolvedValue({ pending: false, repaired: 1, warnings: [] });
  mocks.note.mockReset();
  mocks.assertOwnerCurrent.mockReset();
  mocks.ownsMaintenance = false;
});

it("reports pending work without mutating it during inspection", async () => {
  expect(await checkSharedSandboxWorkspaceRepairPending({}, { shouldRepair: false })).toBe("none");
  await maybeRepairSharedSandboxWorkspaces({}, { shouldRepair: false });
  expect(mocks.repair).not.toHaveBeenCalled();
  expect(mocks.note).toHaveBeenCalledWith(
    expect.stringContaining("doctor --fix"),
    "Sandbox workspaces",
  );
});

it("requires exclusive maintenance before retrying the canonical repair", async () => {
  expect(await checkSharedSandboxWorkspaceRepairPending({}, { shouldRepair: true })).toBe("work");
  await expect(maybeRepairSharedSandboxWorkspaces({}, { shouldRepair: true })).rejects.toThrow(
    "exclusive maintenance ownership",
  );
  expect(mocks.repair).not.toHaveBeenCalled();
  mocks.ownsMaintenance = true;
  mocks.inspect.mockClear();
  await maybeRepairSharedSandboxWorkspaces({}, { shouldRepair: true });
  expect(mocks.inspect).not.toHaveBeenCalled();
  expect(mocks.repair).toHaveBeenCalledTimes(1);
  mocks.repair.mock.calls[0]![0].assertCurrent();
  expect(mocks.assertOwnerCurrent).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "reports an intentionally retained checkout without retrying it (fix: %s)",
  async (shouldRepair) => {
    const recovery =
      "Your existing workspace files remain at /test/checkout. Recover any files needed by shared sandboxes into /test/checkout/shared-a4d26868.";
    mocks.inspect.mockResolvedValue([]);
    mocks.recovery.mockResolvedValue([recovery]);
    expect(await checkSharedSandboxWorkspaceRepairPending({}, { shouldRepair })).toBe("none");
    expect(await maybeRepairSharedSandboxWorkspaces({}, { shouldRepair })).toEqual([recovery]);
    expect(mocks.repair).not.toHaveBeenCalled();
    expect(mocks.note).toHaveBeenCalledWith(
      "Shared workspaces are ready. Some files remain in their previous location.\n" + recovery,
      "Sandbox workspaces",
    );
  },
);

it.each(["access", "existing", "inventory"] as const)(
  "requires an explicit choice to use the separate workspace for %s",
  async (reason) => {
    mocks.ownsMaintenance = true;
    await maybeRepairSharedSandboxWorkspaces({}, { shouldRepair: true });
    const paths = { rootDir: "/shared", workspaceDir: "/shared/workspace", reason };
    const pending = mocks.repair.mock.calls[0]![0].chooseSeparateWorkspace;
    await expect(pending(paths)).resolves.toBeUndefined();
    const selectRuntimeRepair = vi.fn().mockResolvedValue("fresh");
    await maybeRepairSharedSandboxWorkspaces({}, { shouldRepair: true, selectRuntimeRepair });
    const choose = mocks.repair.mock.calls[1]![0].chooseSeparateWorkspace;
    await expect(choose(paths)).resolves.toBe("fresh");
    expect(selectRuntimeRepair).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          { access: "cannot verify", existing: "already contains", inventory: "cannot list" }[
            reason
          ],
        ),
        initialValue: "pending",
        options: [
          expect.objectContaining({ value: "pending" }),
          expect.objectContaining({
            value: "fresh",
            hint: expect.stringContaining("will be available to shared sandboxes"),
          }),
        ],
      }),
      "pending",
    );
  },
);
