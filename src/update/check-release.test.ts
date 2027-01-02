import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { mockLinuxMountInfo } from "../plugins/test-helpers/linux-mountinfo.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import * as stateUpgrade from "../state/state-upgrade-databases.js";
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it("accepts a retired Voice Call log without changing it", async () => {
  const log = path.join(root, "voice-calls", "calls.jsonl");
  await fs.mkdir(path.dirname(log), { recursive: true });
  await fs.writeFile(log, "{}\n");
  const before = listDirectoryTreeStrictSync(root);
  expect(await checkRelease()).toMatchObject({ ok: true });
  expect(listDirectoryTreeStrictSync(root)).toEqual(before);
  expect(await fs.readFile(log, "utf8")).toBe("{}\n");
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
      `PRAGMA user_version=${kind === "state" ? OPENCLAW_STATE_SCHEMA_VERSION + 2 : OPENCLAW_AGENT_SCHEMA_VERSION + 1}`,
    );
    db.close();
    const before = await fs.readFile(file);
    expect(await checkRelease()).toMatchObject({
      ok: false,
      reason: expect.stringContaining(
        kind === "state"
          ? `uses newer schema version ${OPENCLAW_STATE_SCHEMA_VERSION + 2}`
          : "agent-schema-newer",
      ),
    });
    expect(await fs.readFile(file)).toEqual(before);
  },
);

it.each([
  {
    name: "all PostgreSQL",
    mixedConfig: false,
    physical: "postgres" as const,
    version: 41,
    expected: true,
  },
  {
    name: "mixed configured families",
    mixedConfig: true,
    physical: "postgres" as const,
    version: 41,
    expected: false,
  },
  {
    name: "physical SQLite",
    mixedConfig: false,
    physical: "sqlite" as const,
    version: 41,
    expected: false,
  },
  {
    name: "unchanged reader floor",
    mixedConfig: false,
    physical: "postgres" as const,
    version: OPENCLAW_STATE_SCHEMA_VERSION,
    expected: false,
  },
])(
  "advertises online recovery only for protected all-PostgreSQL stores: $name",
  async ({ mixedConfig, physical, version, expected }) => {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        database: {
          engine: "postgres",
          postgres: {
            connection: `postgresql://localhost/disposable-test?host=${encodeURIComponent(path.join(root, "no-postgres-listener"))}`,
          },
          ...(mixedConfig ? { families: { agent: { engine: "sqlite" } } } : {}),
        },
      }),
    );
    const source = path.join(root, "state", "openclaw.sqlite");
    vi.spyOn(stateUpgrade, "preflightStateUpgrade").mockResolvedValue({
      targets: [{ path: source, kind: "state", version, minReader: version, engine: physical }],
      metadataRows: [],
      registeredAgents: [],
    });
    const result = await checkRelease();
    expect(result.ok).toBe(true);
    expect(result.postgresRecoverySources).toEqual(expected ? [source] : undefined);
  },
);
