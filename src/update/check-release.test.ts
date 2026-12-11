import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { mockLinuxMountInfo } from "../plugins/test-helpers/linux-mountinfo.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../state/openclaw-state-schema.js";
import { checkRelease } from "./check-release.js";

let root: string;
let env: NodeJS.ProcessEnv;
let configPath: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-check-release-"));
  env = {
    ...process.env,
    OPENCLAW_STATE_DIR: root,
    OPENCLAW_HOME: root,
    HOME: root,
    USERPROFILE: root,
  };
  configPath = path.join(root, "openclaw.json");
  await fs.copyFile("test/fixtures/config-corpus/enabled-only.json", configPath);
  await fs.mkdir(path.join(root, "state"));
});
afterEach(async () => {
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
    // An older store need not have any current tables for metadata discovery.
    db.exec(`PRAGMA journal_mode = ${journalMode}`);
    db.exec("PRAGMA user_version=1");
    db.close();
    const before = await fs.readFile(file);
    const configBefore = await fs.readFile(configPath);
    const filesBefore = listDirectoryTreeStrictSync(root);
    const result = await checkRelease({ env, configPath });
    expect(result).toMatchObject({ ok: true });
    expect(result.surfaces).toContainEqual({ plugin: "openai", surface: "manifest" });
    expect(await fs.readFile(file)).toEqual(before);
    expect(await fs.readFile(configPath)).toEqual(configBefore);
    const filesAfter = listDirectoryTreeStrictSync(root);
    if (journalMode === "WAL") {
      // Reading a stopped WAL database initializes SQLite's coordination sidecars.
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

const legacyHeartbeatAndWorkshop = JSON.stringify({
  agents: {
    defaults: { heartbeat: { every: "0m" } },
    entries: { main: { heartbeat: { every: "30m" } } },
  },
  skills: { workshop: { autonomous: { mode: "auto" } } },
});

it("admits the legacy heartbeat and Workshop combination without writing config", async () => {
  const authored = legacyHeartbeatAndWorkshop;
  await fs.writeFile(configPath, authored);
  expect(await checkRelease({ env, configPath })).toMatchObject({ ok: true });
  expect(await fs.readFile(configPath, "utf8")).toBe(authored);
});

it.each([
  ["legacy heartbeat cadence", legacyHeartbeatAndWorkshop],
  [
    "core-valid channel heartbeat visibility",
    JSON.stringify({ channels: { telegram: { heartbeat: { showOk: true } } } }),
  ],
])("refuses %s when a current-schema agent database cannot be restored", async (_, authored) => {
  const agentPath = path.join(root, "logs", "openclaw-agent.sqlite");
  await fs.mkdir(path.dirname(agentPath));
  const agent = openNodeSqliteDatabase(agentPath);
  agent.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION}`);
  agent.close();
  const shared = openNodeSqliteDatabase(path.join(root, "state", "openclaw.sqlite"));
  shared.exec(OPENCLAW_STATE_SCHEMA_SQL);
  shared.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`);
  shared
    .prepare("INSERT INTO agent_databases VALUES (?, ?, ?, 1, 0)")
    .run("main", agentPath, OPENCLAW_AGENT_SCHEMA_VERSION);
  shared.close();
  expect(await checkRelease({ env, configPath })).toMatchObject({ ok: true });
  const filesBefore = listDirectoryTreeStrictSync(root);
  const agentBefore = await fs.readFile(agentPath);
  await fs.writeFile(configPath, authored);
  expect(await checkRelease({ env, configPath })).toMatchObject({
    ok: false,
    reason: expect.stringContaining("after retiring legacy heartbeat state"),
  });
  expect(await fs.readFile(agentPath)).toEqual(agentBefore);
  expect(await fs.readFile(configPath, "utf8")).toBe(authored);
  expect(listDirectoryTreeStrictSync(root)).toEqual(filesBefore);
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
    expect(await checkRelease({ env, configPath })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("single-file mount"),
    });
  },
);

it("accepts a config whose agents section has no entries, like every other config reader", async () => {
  // `openclaw models set` on a fresh profile writes this shape; loading adds the implicit `main`.
  await fs.writeFile(
    configPath,
    JSON.stringify({ agents: { defaults: { model: { primary: "openai/gpt-5.5" } } } }),
  );
  expect(await checkRelease({ env, configPath })).toMatchObject({ ok: true });
});

it("admits an unavailable configured plugin path and reports its typed warning", async () => {
  const missing = path.join(root, "missing-plugin");
  await fs.writeFile(configPath, JSON.stringify({ plugins: { load: { paths: [missing] } } }));
  const result = await checkRelease({ env, configPath });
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
    expect(await checkRelease({ env, configPath })).toMatchObject({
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
