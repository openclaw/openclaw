import { expect, it, vi } from "vitest";
import {
  snapshotSourceFamily,
  writeUnreadableNewerStateSchema,
} from "../../state/openclaw-database-preflight.test-support.js";
import { updateStatusCommand } from "./status.js";
import { useUpdateStatusStateFixture } from "./status.state-fixture.test-support.js";

const runtime = vi.hoisted(() => ({
  log: vi.fn(),
  error: vi.fn(),
  writeJson: vi.fn(),
  exit: vi.fn(),
}));
vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: runtime,
}));
vi.mock("../../infra/update-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/update-check.js")>()),
  checkUpdateStatus: async () => ({
    root: "/fixture/openclaw",
    installKind: "package",
    packageManager: "npm",
    registry: { latestVersion: "2026.9.8" },
  }),
}));
vi.mock("./shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared.js")>()),
  resolveUpdateRoot: async () => "/fixture/openclaw",
}));
vi.mock("../../commands/node-runtime-diagnostics.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/node-runtime-diagnostics.js")>()),
  collectNodeRuntimeFindings: async () => [],
}));
vi.mock("../../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/service.js")>()),
  resolveGatewayService: () => ({ readCommand: async () => null }),
}));

const createStateDatabase = useUpdateStatusStateFixture({
  prefix: "openclaw-update-status-readonly-",
});

it.each([true, false])(
  "keeps newer-schema bytes, mtimes, and sidecars unchanged during update inspection (JSON: %s)",
  async (json) => {
    const databasePath = await createStateDatabase();
    writeUnreadableNewerStateSchema(databasePath);
    const before = snapshotSourceFamily(databasePath);

    await updateStatusCommand({ json });

    const output = json
      ? JSON.stringify(runtime.writeJson.mock.lastCall?.[0])
      : runtime.log.mock.calls.flat().join("\n");
    expect(output).toContain("newer schema version");
    expect(output).toMatch(/build.*supports/);
    expect(output).toMatch(/restore.*backup/);
    expect(output).not.toContain("doctor --fix");
    expect(snapshotSourceFamily(databasePath)).toEqual(before);
  },
);
