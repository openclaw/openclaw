import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  getCliProcessTestTimeout,
  runCliProcessChild,
} from "../../../../src/cli/cli-process-child.test-helpers.js";
import { requireNodeSqlite } from "../../../../src/infra/node-sqlite.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../../../../src/state/openclaw-state-db.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const commandTimeout = 60_000;

async function setupBackup() {
  const home = await fs.realpath(tempDirs.make("openclaw-backup-recovery-"));
  const state = path.join(home, "state");
  const archive = path.join(home, "backup.tar.gz");
  const target = path.join(home, "recovery");
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: path.dirname(process.execPath),
    OPENCLAW_HOME: home,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
    OPENCLAW_NO_RESPAWN: "1",
    NO_COLOR: "1",
  };
  await fs.mkdir(state, { mode: 0o700 });
  await fs.writeFile(env.OPENCLAW_CONFIG_PATH, JSON.stringify({ gateway: { mode: "local" } }));

  async function backup(args: string[], expectedCode = 0) {
    const { code, stdout, stderr } = await runCliProcessChild({
      nodeArgs: [path.resolve("openclaw.mjs"), "backup", ...args, "--json"],
      cwd: home,
      env,
      timeoutMs: commandTimeout,
    });
    expect(code, stderr).toBe(expectedCode);
    return JSON.parse(stdout);
  }
  return { state, archive, target, env, backup };
}

it(
  "recovers the verified SQLite and workspace snapshot without rolling back live state",
  async () => {
    const { state, archive, target, env, backup } = await setupBackup();
    const workspace = path.join(state, "workspace");
    await fs.mkdir(workspace);
    const note = path.join(workspace, "MEMORY.md");
    await fs.writeFile(note, "before backup");
    const live = openOpenClawStateDatabase({ env });
    try {
      live.db.exec(
        "CREATE TABLE recovery_marker (value TEXT); INSERT INTO recovery_marker VALUES ('before')",
      );
      const created = await backup(["create", "--verify", "--output", archive]);
      expect(created).toMatchObject({ verified: true, onlyConfig: false, includeWorkspace: true });
      const asset = created.assets.find((entry: { kind: string }) => entry.kind === "state");
      expect(asset).toMatchObject({ sourcePath: state });
      live.db.exec("UPDATE recovery_marker SET value = 'after'");
      await fs.writeFile(note, "after backup");

      const verified = {
        ok: true,
        archiveRoot: created.archiveRoot,
        sqliteInventoryVerified: true,
      };
      expect(await backup(["verify", archive])).toMatchObject(verified);
      expect(await backup(["restore", archive, "--target", target])).toMatchObject({
        ...verified,
        targetPath: target,
      });
      const recovered = path.join(target, asset.archivePath);
      expect(await fs.readFile(path.join(recovered, "workspace", "MEMORY.md"), "utf8")).toBe(
        "before backup",
      );
      const { DatabaseSync } = requireNodeSqlite();
      const snapshot = new DatabaseSync(path.join(recovered, path.relative(state, live.path)), {
        readOnly: true,
      });
      try {
        const query = "SELECT value FROM recovery_marker";
        expect(snapshot.prepare(query).all()).toEqual([{ value: "before" }]);
        expect(live.db.prepare(query).all()).toEqual([{ value: "after" }]);
      } finally {
        snapshot.close();
      }
      expect(await fs.readFile(note, "utf8")).toBe("after backup");
    } finally {
      await closeOpenClawStateDatabaseByPathAsync(live.path);
    }
  },
  getCliProcessTestTimeout(commandTimeout, commandTimeout, commandTimeout),
);

it(
  "refuses damaged archives and occupied targets before a clean restore retry",
  async () => {
    const { archive, target, backup } = await setupBackup();
    const created = await backup(["create", "--output", archive]);
    const damaged = `${archive}.partial`;
    const bytes = await fs.readFile(archive);
    await fs.writeFile(damaged, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const refused = await backup(["restore", damaged, "--target", target], 1);
    expect(refused).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/archive verification failed/i) },
    });
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });

    await fs.mkdir(target);
    const keep = path.join(target, "keep.txt");
    await fs.writeFile(keep, "existing data");
    const restore = ["restore", archive, "--target", target];
    expect(await backup(restore, 1)).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/target directory must be empty/i) },
    });
    expect(await fs.readdir(target)).toEqual(["keep.txt"]);
    expect(await fs.readFile(keep, "utf8")).toBe("existing data");
    await fs.rename(keep, path.join(path.dirname(target), "keep.txt"));
    expect(await backup(restore)).toMatchObject({
      ok: true,
      archiveRoot: created.archiveRoot,
      targetPath: target,
    });
    const asset = created.assets.find((entry: { kind: string }) => entry.kind === "state");
    const config = path.join(target, asset.archivePath, "openclaw.json");
    expect(JSON.parse(await fs.readFile(config, "utf8"))).toEqual({ gateway: { mode: "local" } });
  },
  getCliProcessTestTimeout(commandTimeout, commandTimeout, commandTimeout, commandTimeout),
);
