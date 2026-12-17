import { beforeEach, expect, it, vi } from "vitest";
import {
  checkSharedSandboxWorkspaceRepairPending,
  maybeRepairSharedSandboxWorkspaces,
} from "./doctor-sandbox-workspaces.js";

const mocks = vi.hoisted(() => ({
  inspect: vi.fn(),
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
