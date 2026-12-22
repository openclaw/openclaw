import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolvePrivateSqliteSnapshotStagingRoot } from "../infra/sqlite-private-directory.js";
import { createSqliteSnapshotStagingTokenSync } from "../infra/sqlite-snapshot-staging.js";
import { runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../process/spawn-broker/host.js";
import { supportsSpawnBrokerCommandTransport } from "../process/spawn-broker/pipe.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { startGatewayMaintenanceTimers } from "./server-maintenance.js";
import { waitForMediaCleanupDrainsToSettle } from "./server-media-cleanup-lifecycle.js";
import { createGatewayMaintenanceStateForTest } from "./test-helpers.maintenance-state.js";

// mock-isolation: This storage cleanup regression does not exercise device expiration.
vi.mock("../infra/device-bootstrap.js", () => ({ startDevicePairSetupMaintenance: vi.fn() }));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it("reclaims the installation's abandoned snapshots after startup reconnects", async ({
  onTestFinished,
}) => {
  const home = tempDirs.make("gateway-snapshot-maintenance-");
  await withEnvAsync(
    {
      HOME: home,
      USERPROFILE: home,
      OPENCLAW_STATE_DIR: path.join(home, "state"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      OPENCLAW_GATEWAY_HOST_LIFELINE: undefined,
    },
    async () => {
      const root = resolvePrivateSqliteSnapshotStagingRoot();
      const orphan = createSqliteSnapshotStagingTokenSync(root);
      const payload = path.join(
        orphan.directory,
        ".fs-safe-12345678-1234-4234-8234-123456789abc.tmp",
      );
      fs.writeFileSync(payload, "synthetic abandoned copy");
      orphan.release();
      const old = new Date(Date.now() - 60 * 60_000);
      fs.utimesSync(payload, old, old);
      fs.utimesSync(orphan.directory, old, old);
      const orphans = [orphan.directory];
      const unknown: string[] = [];
      const prefix = path.join(root, "openclaw-sqlite-readonly-v2-");
      for (let index = 0; index < 256; index++) {
        const copy = fs.mkdtempSync(prefix);
        fs.cpSync(orphan.directory, copy, { recursive: true, preserveTimestamps: true });
        fs.utimesSync(copy, old, old);
        orphans.push(copy);
        const missing = fs.mkdtempSync(prefix);
        fs.utimesSync(missing, old, old);
        unknown.push(missing);
      }
      const otherRoot = resolvePrivateSqliteSnapshotStagingRoot({
        ...process.env,
        OPENCLAW_STATE_DIR: path.join(home, "other-state"),
      });
      const other = createSqliteSnapshotStagingTokenSync(otherRoot);
      other.release();
      const clock = createGatewaySchedulerClock();
      const scheduler = createTestGatewayScheduler(clock.clock);
      const errors: string[] = [];
      const broker =
        process.platform === "linux" && supportsSpawnBrokerCommandTransport()
          ? createSpawnBrokerHost()
          : undefined;
      onTestFinished(async () => await broker?.close());
      await broker?.ready();
      const spawn = broker && vi.spyOn(broker, "spawnExeca");
      const timers = runWithSpawnBroker(broker, () =>
        startGatewayMaintenanceTimers({
          ...createGatewayMaintenanceStateForTest(),
          scheduler,
          isNixMode: true,
          logHealth: {
            info: (message) => {
              errors.push(message);
            },
            error: (message) => {
              errors.push(message);
            },
          },
        }),
      );
      try {
        await waitForMediaCleanupDrainsToSettle();
        await clock.advanceBy(120_000);
        expect(fs.existsSync(payload)).toBe(true);
        await clock.advanceBy(10_000);
        for (const directory of orphans) {
          expect(fs.existsSync(directory), errors.join("\n")).toBe(false);
        }
        expect(unknown.every((directory) => fs.existsSync(directory))).toBe(true);
        expect(fs.existsSync(other.directory)).toBe(true);
        if (spawn) {
          expect(spawn.mock.calls.filter(([argv]) => argv.includes("staging-sweep"))).toHaveLength(
            1,
          );
        }
      } finally {
        await timers.stopPeriodicTasks();
        await timers.skillUsageCleanup();
        await scheduler.stop();
      }
    },
  );
});
