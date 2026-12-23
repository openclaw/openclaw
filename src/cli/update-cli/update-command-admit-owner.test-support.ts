import { DatabaseSync } from "node:sqlite";
import { expect, vi } from "vitest";
import * as daemonService from "../../daemon/service.js";
import * as gatewayLock from "../../infra/gateway-lock.js";
import type { UpdateAdmissionVerdict } from "../../infra/update-run-schema.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { updateAdmitCommand } from "./update-command-admit.js";
import { createSelectedTargetStateDatabase } from "./update-command-fresh-preview.test-support.js";

export async function checkForegroundOwner(
  contextPath: string,
  snapshotFiles: () => unknown,
  readVerdict: () => UpdateAdmissionVerdict,
  resetOutput: () => void,
) {
  const databasePath = resolveOpenClawStateSqlitePath();
  createSelectedTargetStateDatabase(databasePath);
  using database = new DatabaseSync(databasePath);
  database.exec("PRAGMA journal_mode=WAL");
  const serviceStatus = vi.fn((): "running" | "stopped" => "stopped");
  const resolveService = daemonService.resolveGatewayService;
  vi.spyOn(daemonService, "resolveGatewayService").mockImplementation((kind) => ({
    ...resolveService(kind),
    readRuntime: async () => ({ status: serviceStatus() }),
  }));
  const pid = 999_999_001;
  const owner = vi
    .spyOn(gatewayLock, "readActiveGatewayLockIdentity")
    .mockResolvedValue({ pid, createdAt: "2026-12-17T00:00:00.000Z", port: 18789 });
  const before = snapshotFiles();
  await updateAdmitCommand(contextPath);
  expect(readVerdict()).toMatchObject({
    verdict: "refuse",
    reasons: [
      expect.objectContaining({
        code: "database-migration-owner-live",
        message: expect.stringContaining(
          `a Gateway (PID ${pid}) still owns it and this update does not stop that Gateway.`,
        ),
      }),
    ],
  });
  expect(process.exitCode).toBe(3);
  expect(snapshotFiles()).toEqual(before);
  serviceStatus.mockReturnValue("running");
  resetOutput();
  await updateAdmitCommand(contextPath);
  expect(readVerdict().verdict).toBe("admit");
  serviceStatus.mockReturnValue("stopped");
  owner.mockResolvedValue(undefined);
  resetOutput();
  await updateAdmitCommand(contextPath);
  expect(readVerdict().verdict).toBe("admit");
  expect(snapshotFiles()).toEqual(before);
}
