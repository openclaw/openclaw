import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createMigrationSummaryFixture } from "../plugin-sdk/migration.test-support.js";
import type { MigrationPlan } from "../plugins/migration-provider.types.js";
import {
  buildSetupMigrationPlanSourceSnapshot,
  buildSetupMigrationTargetSnapshot,
} from "./setup.migration-snapshot.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.platform !== "win32")(
  "preserves persisted migration fingerprints across filesystem traversal changes",
  async () => {
    const root = tempDirs.make("openclaw-migration-fingerprint-");
    const workspaceDir = path.join(root, "workspace");
    const stateDir = path.join(root, "state");
    await fs.mkdir(path.join(workspaceDir, "nested"), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, "empty"));
    await fs.mkdir(path.join(stateDir, "credentials"), { recursive: true });
    await fs.mkdir(path.join(stateDir, "agents"));
    await fs.writeFile(path.join(workspaceDir, "nested", "notes.txt"), "alpha\r\nΩ\0tail\n");
    await fs.writeFile(path.join(workspaceDir, "payload"), Buffer.alloc(80 * 1024, 0xa7));
    await fs.writeFile(path.join(stateDir, "credentials", "fixture"), "synthetic credential\n");
    await fs.writeFile(path.join(root, "source.db"), "synthetic database\n");
    await fs.writeFile(path.join(root, "source.db-wal"), "synthetic WAL\n");
    await fs.symlink("nested/notes.txt", path.join(workspaceDir, "file-link"));
    await fs.symlink("nested", path.join(workspaceDir, "directory-link"));
    await fs.symlink("missing-target", path.join(workspaceDir, "dangling"));
    await fs.symlink(".", path.join(workspaceDir, "cycle"));
    const plan: MigrationPlan = {
      providerId: "fixture",
      source: "fixture",
      items: ["workspace", "source.db", "missing-source"].map((source) => ({
        id: source,
        kind: "memory",
        action: "copy",
        status: "planned",
        source: path.join(root, source),
      })),
      summary: createMigrationSummaryFixture(3, 3, 0),
    };

    const source = await buildSetupMigrationPlanSourceSnapshot(plan);
    const target = await buildSetupMigrationTargetSnapshot({
      config: {
        gateway: { port: 18789 },
        wizard: { lastRunMode: "local", securityAcknowledgedAt: "2026-09-01T00:00:00Z" },
        telemetry: { enabled: false, consentedAt: "2026-09-01T00:00:00Z" },
      },
      stateDir,
      workspaceDir,
    });
    expect({ source, target }).toEqual({
      source: "e6266b4e63d5f3534aecd6bc54dc10e027a9d03ed117ad0378a3abe1752b67ee",
      target: "0aa972f6bef48d23586313cbb04b873d75e547ff8dab7768ce64312cae6728c6",
    });
  },
);
it.each(process.platform === "win32" ? ["directory"] : ["directory", "symlink"])(
  "observes a compared file replaced by a %s without fingerprinting unrelated contents",
  async (kind) => {
    const root = tempDirs.make("openclaw-migration-extra-");
    const source = path.join(root, "compared.json");
    const plan: MigrationPlan = {
      providerId: "fixture",
      source,
      items: [],
      additionalSources: [source],
      summary: createMigrationSummaryFixture(0, 0, 0),
    };
    const snapshot = () => buildSetupMigrationPlanSourceSnapshot(plan);
    const missing = await snapshot();
    const target = kind === "symlink" ? path.join(root, "folder") : source;
    await fs.mkdir(target);
    if (kind === "symlink") {
      await fs.symlink(target, source);
    }
    const directory = await snapshot();
    expect(directory).not.toBe(missing);
    const file = path.join(target, "unrelated");
    await fs.writeFile(file, "first");
    expect(await snapshot()).toBe(directory);
    plan.items.push({ id: "folder", source, kind: "memory", action: "copy", status: "planned" });
    const item = await snapshot();
    await fs.writeFile(file, "second");
    expect(await snapshot()).not.toBe(item);
  },
);
