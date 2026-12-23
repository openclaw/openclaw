import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as legacy from "../config/sessions/legacy-store-inspection.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import * as install from "../infra/install-owner.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import * as sqliteSource from "../infra/sqlite-snapshot-source.js";
import * as registry from "../plugins/doctor-contract-registry.js";
import { createPluginSourceAdmissionPublisher } from "../plugins/plugin-source-admission-store.js";
import { mockLinuxMountInfo } from "../plugins/test-helpers/linux-mountinfo.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../state/openclaw-state-schema.js";
import { checkRelease } from "./check-release.js";

let root: string;
let configPath: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-check-release-"));
  configPath = path.join(root, "openclaw.json");
  for (const name of ["OPENCLAW_STATE_DIR", "OPENCLAW_HOME", "HOME", "USERPROFILE"]) {
    vi.stubEnv(name, root);
  }
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  await fs.copyFile("test/fixtures/config-corpus/enabled-only.json", configPath);
  await fs.mkdir(path.join(root, "state"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it.each([
  ["DELETE", false],
  ["WAL", false],
  ["WAL", true],
] as const)(
  "checks old-schema state without migrating or changing stored data (%s, legacy config: %s)",
  async (journalMode, legacyConfig) => {
    if (legacyConfig) {
      const heartbeat = { every: "4h" };
      await fs.writeFile(
        configPath,
        JSON.stringify({
          agents: {
            defaults: {
              heartbeat,
              compaction: { memoryFlush: { enabled: true, model: "example/model" } },
            },
            entries: { main: { heartbeat } },
          },
        }),
      );
    }
    const file = path.join(root, "state", "openclaw.sqlite");
    const db = openNodeSqliteDatabase(file);
    db.exec(`PRAGMA journal_mode = ${journalMode}`);
    db.exec("PRAGMA user_version=1");
    db.close();
    const before = await fs.readFile(file);
    const configBefore = await fs.readFile(configPath);
    const filesBefore = listDirectoryTreeStrictSync(root);
    const result = await checkRelease();
    expect(result).toMatchObject({ ok: true });
    expect(result.surfaces).toContainEqual({ plugin: "openai", surface: "manifest" });
    expect(await fs.readFile(file)).toEqual(before);
    expect(await fs.readFile(configPath)).toEqual(configBefore);
    const filesAfter = listDirectoryTreeStrictSync(root);
    if (journalMode === "WAL") {
      expect((await fs.stat(`${file}-wal`)).size).toBe(0);
      expect(
        filesAfter.filter(
          ({ relativePath }) =>
            relativePath !== "state/openclaw.sqlite-wal" &&
            relativePath !== "state/openclaw.sqlite-shm",
        ),
      ).toEqual(filesBefore);
    } else {
      expect(filesAfter).toEqual(filesBefore);
    }
  },
);

it("keeps plugin publication disabled while checking an included legacy config", async () => {
  const read = registry.readPluginDoctorContracts;
  const publishers: boolean[] = [];
  using contracts = vi.spyOn(registry, "readPluginDoctorContracts");
  contracts.mockImplementation((params) => {
    publishers.push(Boolean(createPluginSourceAdmissionPublisher()));
    return read(params);
  });
  await fs.writeFile(configPath, JSON.stringify({ $include: "settings.json" }));
  await fs.writeFile(
    path.join(root, "settings.json"),
    JSON.stringify({ agents: { defaults: { heartbeat: { every: "4h" } } } }),
  );
  await checkRelease();
  expect(publishers).toEqual([false]);
});

it("checks bulk imports across agents in place without a live owner and admits the retry", async ({
  onTestFinished,
}) => {
  const db = openNodeSqliteDatabase(path.join(root, "state", "openclaw.sqlite"));
  db.exec(OPENCLAW_STATE_SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`);
  db.close();
  const snapshot = vi.spyOn(sqliteSource, "prepareSqliteReadOnlyLocationSync");
  const asyncSnapshot = vi.spyOn(sqliteSource, "prepareSqliteReadOnlyLocation");
  onTestFinished(() => {
    snapshot.mockRestore();
    asyncSnapshot.mockRestore();
  });
  const dirs = ["main", "second"].map((agent) => path.join(root, "agents", agent, "sessions"));
  for (const dir of dirs) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "sessions.json"), "{}");
    const agent = path.join(dir, "..", "agent");
    await fs.mkdir(agent, { recursive: true });
    using store = openNodeSqliteDatabase(path.join(agent, "openclaw-agent.sqlite"));
    store.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION}`);
  }
  const listing = vi
    .spyOn(legacy, "listLegacySessionTranscriptFiles")
    .mockImplementation((dir) =>
      Array.from({ length: 30_000 }, (_, i) => path.join(dir, `${i}.jsonl`)),
    );
  onTestFinished(() => listing.mockRestore());
  const before = listDirectoryTreeStrictSync(root);
  expect(await checkRelease()).toMatchObject({
    ok: false,
    reason: expect.stringContaining("doctor --session-sqlite import --session-sqlite-all-agents"),
  });
  using owner = vi.spyOn(install, "readInstallOwner");
  owner.mockResolvedValueOnce({
    schemaVersion: 1,
    owner: "macos-app",
    displayName: "OpenClaw.app",
    updateHint: "Update the app.",
  });
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  const { reason } = await checkRelease();
  expect.soft(reason).toContain("openclaw.mjs");
  expect(reason).toContain("--profile work doctor --session-sqlite import");
  expect.soft(reason).not.toContain("npm exec");
  let count = 60_000;
  listing.mockImplementation((dir) => {
    if (path.basename(path.dirname(dir)) === "second") {
      throw Object.assign(new Error("unreadable sessions"), { code: "EACCES" });
    }
    return Array.from({ length: count }, (_, i) => path.join(dir, `${i}.jsonl`));
  });
  expect((await checkRelease()).reason).toContain("Doctor needs access to");
  expect(snapshot).not.toHaveBeenCalled();
  expect(asyncSnapshot).not.toHaveBeenCalled();
  expect(listDirectoryTreeStrictSync(root)).toEqual(before);
  await fs.mkdir(path.join(root, "agents", "main", "sessions", "before-import"));
  count = 0;
  expect((await checkRelease()).ok).toBe(true);
});

it.runIf(process.platform === "linux")(
  "refuses a repair that would replace a mounted config",
  async ({ onTestFinished }) => {
    await fs.writeFile(
      configPath,
      JSON.stringify({ agents: { defaults: { heartbeat: { every: "4h" } } } }),
    );
    const mount = mockLinuxMountInfo([await fs.realpath(configPath)]);
    onTestFinished(() => mount.mockRestore());
    expect(await checkRelease()).toMatchObject({
      ok: false,
      reason: expect.stringContaining("single-file mount"),
    });
  },
);

it("accepts a config whose agents section has no entries, like every other config reader", async () => {
  await fs.writeFile(
    configPath,
    JSON.stringify({ agents: { defaults: { model: { primary: "openai/gpt-5.5" } } } }),
  );
  expect(await checkRelease()).toMatchObject({ ok: true });
});

it("admits an unavailable configured plugin path and reports its typed warning", async () => {
  const missing = path.join(root, "missing-plugin");
  await fs.writeFile(configPath, JSON.stringify({ plugins: { load: { paths: [missing] } } }));
  const result = await checkRelease();
  expect(result.ok).toBe(true);
  expect(result.warnings).toContainEqual({
    code: "configured-plugin-path-unavailable",
    message: expect.stringContaining(missing),
  });
});

it.each(["state", "agent"] as const)(
  "refuses a newer %s schema by reading its file directly",
  async (kind) => {
    const dir =
      kind === "state" ? path.join(root, "state") : path.join(root, "agents", "main", "agent");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, kind === "state" ? "openclaw.sqlite" : "openclaw-agent.sqlite");
    const db = openNodeSqliteDatabase(file);
    db.exec(
      `PRAGMA user_version=${(kind === "state" ? OPENCLAW_STATE_SCHEMA_VERSION : OPENCLAW_AGENT_SCHEMA_VERSION) + 1}`,
    );
    db.close();
    const before = await fs.readFile(file);
    expect(await checkRelease()).toMatchObject({
      ok: false,
      reason: expect.stringContaining(
        kind === "state"
          ? `uses newer schema version ${OPENCLAW_STATE_SCHEMA_VERSION + 1}`
          : "agent-schema-newer",
      ),
    });
    expect(await fs.readFile(file)).toEqual(before);
  },
);
