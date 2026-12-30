import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { loadPluginManifest } from "../plugins/manifest.js";
import {
  createColdPluginConfig,
  createColdPluginFixture,
} from "../plugins/test-helpers/cold-plugin-fixtures.js";
import {
  backupCase,
  createVerifiedBackup,
  restoreBackup,
} from "./backup-create-family.test-support.js";
import * as tarWalk from "./backup-tar-walk.js";

it(
  "restores committed Codex data when WAL checkpoints run during archive capture",
  backupCase({ prefix: "backup-codex-checkpoint-" })(async (state) => {
    const codex = loadPluginManifest(path.resolve("extensions/codex"));
    if (!codex.ok) {
      throw new Error(codex.error);
    }
    const pluginRoot = state.path("codex-plugin");
    await fs.mkdir(pluginRoot);
    createColdPluginFixture({
      rootDir: pluginRoot,
      pluginId: "codex",
      manifest: { backupResources: codex.manifest.backupResources },
    });
    await state.writeConfig(createColdPluginConfig(pluginRoot, "codex"));
    const codexHome = path.join(state.agentDir(), "codex-home");
    await fs.mkdir(codexHome, { recursive: true });
    const writers = new Map<string, DatabaseSync>();
    const checkpointed = new Set<string>();
    const archivedDatabases = new Map<string, string>();
    const walk = tarWalk.walkBackupTar;
    using _ = vi.spyOn(tarWalk, "walkBackupTar").mockImplementation((params) =>
      walk({
        ...params,
        onEntry(sourcePath, header) {
          params.onEntry(sourcePath, header);
          const name = path.posix.basename(header.path ?? "");
          if (writers.has(name) && header.path?.includes("/codex-home/")) {
            archivedDatabases.set(sourcePath, name);
          }
        },
        onProgress(sourcePath, bytes) {
          params.onProgress(sourcePath, bytes);
          const name = archivedDatabases.get(sourcePath);
          if (bytes && name && !checkpointed.has(name)) {
            expect(
              writers.get(name)!.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(),
            ).toMatchObject({
              busy: 0,
            });
            checkpointed.add(name);
          }
        },
      }),
    );
    try {
      for (const name of [
        "state_5.sqlite",
        "goals_1.sqlite",
        "memories_1.sqlite",
        "memories_v2_1.sqlite",
        "queue_1.sqlite",
        "thread_history_1.sqlite",
        "agent_message_board_1.sqlite",
        "message_board_guardian_1.sqlite",
      ]) {
        const writer = new DatabaseSync(path.toNamespacedPath(path.join(codexHome, name)));
        writers.set(name, writer);
        writer.exec(
          "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;" +
            "CREATE TABLE committed_data (value TEXT);" +
            "INSERT INTO committed_data VALUES ('checkpointed');" +
            "PRAGMA wal_checkpoint(TRUNCATE);" +
            "INSERT INTO committed_data VALUES ('committed-in-wal');",
        );
      }
      const backup = await createVerifiedBackup(state);
      expect(backup.verified).toBe(true);
      expect(checkpointed).toEqual(new Set(writers.keys()));
      const restored = await restoreBackup(state, backup);
      const asset = backup.assets.find((entry) => entry.kind === "state")!;
      const restoredHome = path.join(
        restored.targetPath,
        asset.archivePath,
        path.relative(state.stateDir, codexHome),
      );
      for (const name of writers.keys()) {
        using recovered = new DatabaseSync(path.toNamespacedPath(path.join(restoredHome, name)), {
          readOnly: true,
        });
        expect(recovered.prepare("PRAGMA integrity_check").get()).toEqual({
          integrity_check: "ok",
        });
        expect
          .soft(recovered.prepare("SELECT value FROM committed_data ORDER BY rowid").all(), name)
          .toEqual([{ value: "checkpointed" }, { value: "committed-in-wal" }]);
      }
    } finally {
      for (const writer of writers.values()) {
        writer.close();
      }
    }
  }),
);
