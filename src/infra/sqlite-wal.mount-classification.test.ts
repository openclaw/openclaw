import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { probeTreeClone } from "@openclaw/fs-safe/copy";
import { expect, it, vi } from "vitest";
import { sqliteMaintenanceFixture } from "./sqlite-maintenance-fixture.test-support.js";

const resources = sqliteMaintenanceFixture();

vi.mock("@openclaw/fs-safe/copy", { spy: true });

function mockDarwinMountMetadata(mount: () => string): void {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.spyOn(fs, "statfsSync").mockImplementation(() => {
    throw new Error("statfs unavailable");
  });
  vi.spyOn(fs, "readFileSync").mockImplementation(() => {
    throw new Error("no proc mountinfo");
  });
  vi.spyOn(childProcess, "execFileSync").mockImplementation(mount);
}

function journalMode(databasePath: string): unknown {
  return resources.wal({ databasePath }).writer.prepare("PRAGMA journal_mode;").get();
}

it.runIf(process.platform !== "win32").each(["canonical", "aliased"])(
  "classifies %s APFS paths on macOS, forking mount only for aliases",
  (pathKind) => {
    const root = fs.realpathSync(resources.dir("openclaw-sqlite-apfs-"));
    const directory = path.join(root, "database");
    fs.mkdirSync(directory);
    const alias = path.join(root, "alias");
    fs.symlinkSync(directory, alias);
    mockDarwinMountMetadata(() => `/dev/disk3s5 on ${root} (apfs, local)\n`);
    vi.mocked(probeTreeClone).mockReturnValue("apfs");

    const mode = journalMode(
      path.join(pathKind === "canonical" ? directory : alias, "state.sqlite"),
    );

    expect(childProcess.execFileSync).toHaveBeenCalledTimes(pathKind === "canonical" ? 0 : 1);
    expect(mode).toEqual({ journal_mode: "wal" });
  },
);

it.runIf(process.platform !== "win32")(
  "keeps rows left in -wal when a Docker Desktop bind mount switches to rollback",
  () => {
    const source = resources.wal();
    source.writer.exec(
      "PRAGMA wal_autocheckpoint = 0; CREATE TABLE entries (id TEXT); INSERT INTO entries VALUES ('only-in-wal');",
    );
    const directory = fs.realpathSync(resources.dir("openclaw-sqlite-fakeowner-"));
    const databasePath = path.join(directory, "openclaw.sqlite");
    // Copying the live pair leaves what a killed Gateway leaves: commits only in -wal.
    fs.copyFileSync(source.databasePath, databasePath);
    fs.copyFileSync(`${source.databasePath}-wal`, `${databasePath}-wal`);
    expect(fs.readFileSync(databasePath).includes("only-in-wal")).toBe(false);
    const readFileSync = fs.readFileSync;
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.spyOn(fs, "readFileSync").mockImplementation((...args) =>
      args[0] === "/proc/self/mountinfo"
        ? `210 201 0:46 / ${directory} rw,nosuid,nodev,relatime - fakeowner /run/host_mark/Users rw,fakeowner\n`
        : readFileSync(...args),
    );

    const { writer } = resources.wal({ databasePath });

    expect(writer.prepare("PRAGMA journal_mode;").get()).toEqual({ journal_mode: "delete" });
    expect(writer.prepare("SELECT id FROM entries").all()).toEqual([{ id: "only-in-wal" }]);
    expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
  },
);

it("preserves WAL policy when mount classification fails without timing out", () => {
  mockDarwinMountMetadata(() => {
    throw Object.assign(new Error("spawnSync mount ENOENT"), { code: "ENOENT" });
  });
  vi.mocked(probeTreeClone).mockReturnValue(undefined);

  expect(journalMode(resources.file())).toEqual({ journal_mode: "wal" });
  expect(childProcess.execFileSync).toHaveBeenCalledTimes(1);
});

it.runIf(process.platform !== "win32")(
  "climbs to the surviving parent mount on ENOENT from realpath while propagating other errors",
  async () => {
    const { resolvePathJournalPolicy } = await import("./sqlite-wal-filesystem.js");
    const root = fs.realpathSync(resources.dir("openclaw-sqlite-vanishing-agent-"));
    const agentDir = path.join(root, "agents", "retired-agent", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const databasePath = path.join(agentDir, "openclaw-agent.sqlite");
    const readFileSync = fs.readFileSync;
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.spyOn(fs, "readFileSync").mockImplementation((...args) =>
      args[0] === "/proc/self/mountinfo"
        ? `210 201 0:46 / ${root} rw,nosuid,nodev,relatime - fakeowner /run/host_mark/Users rw,fakeowner\n`
        : readFileSync(...args),
    );
    const realpathSync = fs.realpathSync;
    let removed = false;
    const realpathSpy = vi.spyOn(fs, "realpathSync").mockImplementation((target, options) => {
      if (!removed && String(target) === agentDir) {
        removed = true;
        fs.rmSync(agentDir, { recursive: true, force: true });
      }
      return realpathSync(target, options);
    });

    expect(resolvePathJournalPolicy(databasePath)).toBe("rollback");
    expect(removed).toBe(true);

    fs.mkdirSync(agentDir, { recursive: true });
    realpathSpy.mockImplementation((target, options) => {
      if (String(target) === agentDir) {
        throw Object.assign(new Error("EIO: input/output error, realpath"), { code: "EIO" });
      }
      return realpathSync(target, options);
    });

    expect(() => resolvePathJournalPolicy(databasePath)).toThrow(/EIO/);
  },
);
