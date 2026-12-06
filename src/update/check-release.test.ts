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
  "checks old-schema state without migrating or writing artifacts (%s, legacy config: %s)",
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
    expect(listDirectoryTreeStrictSync(root)).toEqual(filesBefore);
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
    expect(await checkRelease({ env, configPath })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("single-file mount"),
    });
  },
);

it.runIf(process.platform === "linux")(
  "refuses a repair that would replace a mounted include without writing either file",
  async ({ onTestFinished }) => {
    const includePath = path.join(root, "diagnostics.json");
    const config = JSON.stringify({ diagnostics: { $include: "diagnostics.json" } });
    const included = JSON.stringify({ otel: { protocol: "grpc" } });
    await fs.writeFile(configPath, config);
    await fs.writeFile(includePath, included);
    expect(await checkRelease({ env, configPath })).toMatchObject({ ok: true });

    const mount = mockLinuxMountInfo([await fs.realpath(includePath)]);
    onTestFinished(() => mount.mockRestore());
    expect(await checkRelease({ env, configPath })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("cannot restore changed included config"),
    });
    expect(await fs.readFile(configPath, "utf8")).toBe(config);
    expect(await fs.readFile(includePath, "utf8")).toBe(included);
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
