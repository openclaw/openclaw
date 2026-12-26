import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { stampConfigWriteMetadata } from "../config/io.meta.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { mockLinuxMountInfo } from "../plugins/test-helpers/linux-mountinfo.js";
import * as fetchProviders from "../plugins/web-fetch-providers.runtime.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import { createWebFetchTestProvider } from "../test-utils/web-provider-runtime.test-helpers.js";
import * as version from "../version.js";
import { checkRelease } from "./check-release.js";

vi.mock("../version.js", async (original) => ({
  ...(await original<typeof import("../version.js")>()),
  get VERSION() {
    return "2026.12.17";
  },
}));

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

it.runIf(process.platform === "linux")(
  "refuses a repair that would replace a mounted config",
  async () => {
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

it.each(["read-only", "include"])(
  "keeps the current release serving until the %s config preserves the verified fetch slot",
  async (source) => {
    vi.stubEnv("OPENCLAW_CONFIG_READONLY", source === "read-only" ? "1" : undefined);
    const providers = vi
      .spyOn(fetchProviders, "resolvePluginWebFetchProvidersAsync")
      .mockResolvedValue([
        createWebFetchTestProvider({
          id: "reader",
          pluginId: "reader",
          autoDetectOrder: 50,
          credentialPath: "plugins.entries.reader.config.webFetch.apiKey",
          getConfiguredCredentialValue: () => "fixture",
        }),
      ]);
    onTestFinished(() => providers.mockRestore());
    const config = {
      meta: { lastTouchedVersion: "2026.12.18" },
      tools: { web: { fetch: { maxChars: 4321 } } },
    };
    const leaf = path.join(root, "fetch-settings.json");
    const includeRoot = {
      ...config,
      tools: { web: { fetch: { $include: "./fetch-settings.json" } } },
    };
    const original = JSON.stringify(source === "include" ? includeRoot : config);
    const leafBytes = JSON.stringify(config.tools.web.fetch);
    await fs.writeFile(configPath, original);
    if (source === "include") {
      await fs.writeFile(leaf, leafBytes);
    }
    expect(await checkRelease()).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/authoritative config.*tools.web.fetch.provider.*reader/),
    });
    expect(await fs.readFile(configPath, "utf8")).toBe(original);
    const selected = { ...config.tools.web.fetch, provider: "reader" };
    if (source === "include") {
      expect(await fs.readFile(leaf, "utf8")).toBe(leafBytes);
      await fs.writeFile(leaf, JSON.stringify(selected));
    } else {
      await fs.writeFile(
        configPath,
        JSON.stringify({ ...config, tools: { web: { fetch: selected } } }),
      );
    }
    expect(await checkRelease()).toMatchObject({ ok: true });
  },
);

it.each([
  ["2026.12.18", false],
  ["2026.12.18", true],
  ["2026.12.20", false],
  ["2026.12.20", true],
  ["2026.12.21", false],
  ["2026.12.21", true],
] as const)(
  "keeps %s history uncompleted and only blocks a current fetch source (keyed: %s)",
  async (lastTouchedVersion, keyed) => {
    vi.stubEnv("READER_API_KEY", undefined);
    const raw = JSON.stringify({
      meta: { lastTouchedVersion },
      gateway: { mode: "local" },
    });
    await fs.writeFile(configPath, raw);
    const providers = vi
      .spyOn(fetchProviders, "resolvePluginWebFetchProvidersAsync")
      .mockResolvedValue([
        createWebFetchTestProvider({
          id: "reader",
          pluginId: "reader",
          credentialPath: "plugins.entries.reader.config.apiKey",
          getConfiguredCredentialValue: () => (keyed ? "synthetic" : undefined),
        }),
      ]);
    onTestFinished(() => providers.mockRestore());
    const result = await checkRelease();
    expect(result.ok).toBe(!keyed);
    if (keyed) {
      expect(result.reason).toMatch(/config set.*reader.*updated CLI/is);
    } else {
      expect(result.warnings).toContainEqual({
        code: "web-fetch-provider-unverified",
        message: expect.stringMatching(/built-in.*hosted.*config set.*config unset/is),
      });
    }
    expect(await fs.readFile(configPath, "utf8")).toBe(raw);
  },
);

it("holds a search-scoped fetch credential when there is no prior search-only declaration", async () => {
  const raw = JSON.stringify({
    meta: { lastTouchedVersion: "2026.12.18" },
    gateway: { mode: "local" },
  });
  await fs.writeFile(configPath, raw);
  const p = vi.spyOn(fetchProviders, "resolvePluginWebFetchProvidersAsync").mockResolvedValue([
    createWebFetchTestProvider({
      id: "future-reader",
      pluginId: "future-reader",
      credentialPath: "plugins.entries.future-reader.config.webSearch.apiKey",
      getConfiguredCredentialValue: () => "search-only",
    }),
  ]);
  onTestFinished(() => p.mockRestore());
  const result = await checkRelease();
  expect(result).toMatchObject({
    ok: false,
    reason: expect.stringMatching(
      /config set tools.web.fetch.provider future-reader.*updated CLI/is,
    ),
  });
  expect(await fs.readFile(configPath, "utf8")).toBe(raw);
});

it.each([
  ["database", true, false, false],
  ["database", false, true, false],
  ["session file", true, false, false],
  ["session file", false, true, false],
  ["empty", true, true, false],
  ["native v0", true, false, true],
  ["native v0", false, true, true],
  ["empty", true, true, true],
] as const)(
  "checks retained %s (keyed: %s, admitted: %s, unstamped root present: %s)",
  async (kind, keyed, admitted, rootPresent) => {
    const raw = JSON.stringify({ gateway: { mode: "local" } });
    if (rootPresent) {
      await fs.writeFile(configPath, raw);
    } else {
      await fs.unlink(configPath);
    }
    const database = path.join(root, "state", "openclaw.sqlite");
    if (kind === "database") {
      const { openOpenClawStateDatabase } = await import("../state/openclaw-state-db.js");
      const { closeOpenClawStateDatabaseAsync } =
        await import("../state/openclaw-state-db-cache.js");
      openOpenClawStateDatabase({ env: process.env })
        .db.prepare("UPDATE schema_meta SET app_version=? WHERE meta_key='primary'")
        .run("2026.12.19");
      await closeOpenClawStateDatabaseAsync();
    } else if (kind === "native v0") {
      using db = openNodeSqliteDatabase(database);
      db.exec(
        "CREATE TABLE native_fixture (id INTEGER PRIMARY KEY); INSERT INTO native_fixture VALUES (1)",
      );
    } else if (kind === "session file") {
      const dir = path.join(root, "agents", "main", "sessions");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "sessions.json"), "{}");
    }
    const nativeBytes = kind === "native v0" ? await fs.readFile(database) : undefined;
    vi.stubEnv("READER_API_KEY", keyed ? "synthetic" : undefined);
    const providers = vi
      .spyOn(fetchProviders, "resolvePluginWebFetchProvidersAsync")
      .mockResolvedValue([
        createWebFetchTestProvider({
          id: "reader",
          pluginId: "reader",
          credentialPath: "plugins.entries.reader.config.apiKey",
        }),
      ]);
    onTestFinished(() => providers.mockRestore());
    const result = await checkRelease();
    expect(result.ok).toBe(admitted);
    if (!admitted) {
      expect(result.reason).toMatch(/config set tools.web.fetch.provider reader.*config unset/is);
    } else {
      expect(result.warnings?.some((w) => w.code === "web-fetch-provider-unverified")).toBe(
        kind !== "empty",
      );
    }
    if (rootPresent) {
      expect(await fs.readFile(configPath, "utf8")).toBe(raw);
    } else {
      await expect(fs.stat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
    }
    if (nativeBytes) {
      expect(await fs.readFile(database)).toEqual(nativeBytes);
    } else if (kind !== "database") {
      await expect(fs.stat(database)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it.each([
  ["2026.12.17", undefined, false],
  ["2026.12.17", "missing-reader", false],
  ["2026.12.21", undefined, true],
] as const)(
  "refuses an unproved equal writer %s with saved provider %s (config stamped: %s)",
  async (writer, saved, stamped) => {
    const build = vi.spyOn(version, "VERSION", "get").mockReturnValue(writer);
    onTestFinished(() => build.mockRestore());
    const { openOpenClawStateDatabase } = await import("../state/openclaw-state-db.js");
    const { closeOpenClawStateDatabaseAsync } = await import("../state/openclaw-state-db-cache.js");
    const db = openOpenClawStateDatabase({ env: process.env }).db;
    db.prepare("UPDATE schema_meta SET app_version=? WHERE meta_key='primary'").run(writer);
    await closeOpenClawStateDatabaseAsync();
    const raw = JSON.stringify({
      ...(stamped ? { meta: { lastTouchedVersion: writer } } : {}),
      gateway: { mode: "local" },
      ...(saved ? { tools: { web: { fetch: { provider: saved } } } } : {}),
    });
    await fs.writeFile(configPath, raw);
    const providers = vi
      .spyOn(fetchProviders, "resolvePluginWebFetchProvidersAsync")
      .mockResolvedValue([
        createWebFetchTestProvider({
          id: "reader",
          pluginId: "reader",
          autoDetectOrder: 50,
          credentialPath: "",
          getConfiguredCredentialValue: () => "fixture",
        }),
      ]);
    onTestFinished(() => providers.mockRestore());
    expect(await checkRelease()).toMatchObject({
      ok: false,
      reason: expect.stringMatching(
        /same version.*config set tools.web.fetch.provider reader.*config set tools.web.fetch.enabled false.*retry the update.*updated CLI.*config unset tools.web.fetch.provider.*restore/is,
      ),
    });
    expect(await fs.readFile(configPath, "utf8")).toBe(raw);
    if (saved) {
      const previous = JSON.parse(raw);
      const unrelated = stampConfigWriteMetadata(
        { ...previous, tools: { web: { fetch: { provider: saved, maxChars: 4321 } } } },
        writer,
        previous,
      );
      expect(unrelated.meta?.migrations?.webFetchProvider).toBeUndefined();
      await fs.writeFile(configPath, JSON.stringify(unrelated));
      expect((await checkRelease()).reason).toContain(saved);
      await fs.writeFile(
        configPath,
        JSON.stringify({ tools: { web: { fetch: { provider: "reader" } } } }),
      );
      expect(await checkRelease()).toMatchObject({ ok: true });
    }
    await fs.writeFile(
      configPath,
      JSON.stringify({
        gateway: { mode: "local" },
        tools: { web: { fetch: { ...(saved ? { provider: saved } : {}), enabled: false } } },
      }),
    );
    expect(await checkRelease()).toMatchObject({ ok: true });
  },
);

it("does not infer a previous selection from an unreadable or restored file credential", async () => {
  const keyfile = path.join(root, "reader-secret.json");
  const ref = { source: "file", provider: "fixture", id: "/key" };
  const raw = JSON.stringify({
    meta: { lastTouchedVersion: "2026.12.18" },
    plugins: { entries: { firecrawl: { config: { webFetch: { apiKey: ref } } } } },
    secrets: { providers: { fixture: { source: "file", path: keyfile } } },
  });
  const providers = vi
    .spyOn(fetchProviders, "resolvePluginWebFetchProvidersAsync")
    .mockResolvedValue([
      createWebFetchTestProvider({
        id: "firecrawl",
        pluginId: "firecrawl",
        autoDetectOrder: 50,
        credentialPath: "plugins.entries.firecrawl.config.webFetch.apiKey",
        getConfiguredCredentialValue: () => ref,
      }),
    ]);
  onTestFinished(() => providers.mockRestore());
  await fs.writeFile(configPath, raw);
  expect(await checkRelease()).toMatchObject({
    ok: false,
    reason: expect.stringMatching(/file credential.*firecrawl.*config set.*config unset/is),
  });
  expect(await fs.readFile(configPath, "utf8")).toBe(raw);
  await fs.writeFile(keyfile, JSON.stringify({ key: "synthetic" }), { mode: 0o600 });
  expect(await checkRelease()).toMatchObject({
    ok: false,
    reason: expect.stringContaining("config set tools.web.fetch.provider firecrawl"),
  });
  await fs.writeFile(
    configPath,
    JSON.stringify({ ...JSON.parse(raw), tools: { web: { fetch: { provider: "firecrawl" } } } }),
  );
  expect(await checkRelease()).toMatchObject({ ok: true });
});

it("keeps a writable executable-backed fetch choice on the old release until decided", async () => {
  const marker = path.join(root, "executed");
  const ref = { source: "exec", provider: "fixture", id: "key" };
  const config = {
    meta: { lastTouchedVersion: "2026.12.18" },
    plugins: { entries: { firecrawl: { config: { webFetch: { apiKey: ref } } } } },
    secrets: {
      providers: {
        fixture: {
          source: "exec",
          command: process.execPath,
          args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker],
        },
      },
    },
  };
  const providers = vi
    .spyOn(fetchProviders, "resolvePluginWebFetchProvidersAsync")
    .mockResolvedValue([
      createWebFetchTestProvider({
        id: "firecrawl",
        pluginId: "firecrawl",
        autoDetectOrder: 50,
        credentialPath: "plugins.entries.firecrawl.config.webFetch.apiKey",
        getConfiguredCredentialValue: () => ref,
      }),
    ]);
  onTestFinished(() => providers.mockRestore());
  const raw = JSON.stringify(config);
  await fs.writeFile(configPath, raw);
  expect(await checkRelease()).toMatchObject({
    ok: false,
    reason: expect.stringMatching(/executable credential.*was not run.*provider firecrawl/s),
  });
  expect(await fs.readFile(configPath, "utf8")).toBe(raw);
  await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  await fs.writeFile(
    configPath,
    JSON.stringify({ ...config, tools: { web: { fetch: { provider: "firecrawl" } } } }),
  );
  expect(await checkRelease()).toMatchObject({ ok: true });
});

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
