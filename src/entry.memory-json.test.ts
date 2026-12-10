import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { Command } from "commander";
import { loadSqliteVecExtension } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { clearRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawStateDatabaseAsync,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { describe, expect, it, type TestContext, vi } from "vitest";
import {
  embeddingEndpoint,
  selectedModelPath,
  type WireEvent,
} from "../test/fixtures/llama-cpp-upgrade/wire.mts";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
  respondJson,
} from "../test/helpers/gateway-integration-fixtures.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../test/helpers/openclaw-test-instance.js";
import { awaitGateBeforeSettlement } from "../test/helpers/promise.js";
import { runQaGatewayTestFixture } from "../test/helpers/qa-gateway-test-lifetime.js";
import { createTempDirTracker } from "../test/helpers/temp-dir.js";
import { withConsoleLogsRoutedToStderrForJson } from "./cli/json-output-mode.js";
import { CliPluginInvocationResources } from "./cli/plugin-invocation-resources.js";
import {
  createBuiltRuntime,
  ISOLATED_RUNTIME_NODE_ARGS,
} from "./commands/doctor-config-preflight.process.test-support.js";
import type { OpenClawConfig } from "./config/types.js";
import { runMainOrRootHelp } from "./entry.js";
import { openNodeSqliteDatabase } from "./infra/node-sqlite.js";
import { resetLogger, setLoggerOverride } from "./logging/logger.js";
import { createPluginCliLoadSession } from "./plugins/cli-registry-loader.js";
import { registerPluginCliCommandsFromValidatedConfig } from "./plugins/cli.js";
import { createPluginCache, retirePluginCache } from "./plugins/plugin-cache.js";
import { createDeferredCore } from "./shared/deferred.js";
import { resolveTestNodeExecPath } from "./test-utils/node-process.js";
import { acquireTestPortBlock } from "./test-utils/port-claims.js";

type MemoryRootFixture = {
  workspaceDir: string;
  stdout: () => string;
  stderr: () => string;
  invoke: (args: string[]) => Promise<void>;
};

function memoryConfig(workspace: string, baseUrl?: string): OpenClawConfig {
  return {
    cron: baseUrl ? { enabled: false } : undefined,
    agents: {
      ownership: "explicit",
      defaults: {
        workspace,
        skipBootstrap: baseUrl ? true : undefined,
        model: baseUrl ? { primary: "fixture/unused" } : undefined,
      },
      entries: { main: {} },
    },
    plugins: {
      allow: ["memory-core"],
      slots: { memory: "memory-core" },
      entries: baseUrl
        ? { "memory-core": { config: { dreaming: { enabled: false } } } }
        : undefined,
    },
    memory: {
      search: baseUrl
        ? {
            provider: "openai-compatible",
            model: "synthetic-embedding",
            fallback: "none",
            sources: ["memory"],
            remote: { baseUrl, apiKey: "fixture-unused-key" },
            query: { minScore: 0.2 },
          }
        : { provider: "none", sources: ["memory"], store: { vector: { enabled: false } } },
    },
    gateway: baseUrl ? { mode: "local", bind: "loopback" } : undefined,
    hooks: baseUrl ? { enabled: false } : undefined,
    tools: baseUrl ? { allow: ["memory_search"] } : undefined,
  };
}

function expectJsonFailure({ stdout, stderr }: MemoryRootFixture, message: string) {
  expect(JSON.parse(stdout())).toEqual({ ok: false, error: { type: "cli_error", message } });
  expect(stderr().trim()).toBe(message);
  expect(process.exitCode).toBe(1);
}

async function withMemoryRoot(run: (fixture: MemoryRootFixture) => Promise<void>) {
  // A later invocation must not adopt roots retained after failed owner drainage.
  const tempDirs = createTempDirTracker();
  const root = tempDirs.make("openclaw-entry-memory-json-");
  const workspaceDir = path.join(root, "workspace");
  const previousExitCode = process.exitCode;
  const output = { stdout: "", stderr: "" };
  const cache = createPluginCache();
  try {
    await fs.mkdir(workspaceDir, { recursive: true });
    for (const [name, value] of Object.entries({
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
      OPENCLAW_DEBUG: "0",
      OPENCLAW_BUNDLED_PLUGINS_DIR: fileURLToPath(new URL("../extensions", import.meta.url)),
    })) {
      vi.stubEnv(name, value);
    }
    // The real early-diagnostic dotenv loader must see only this empty fixture.
    vi.spyOn(process, "cwd").mockReturnValue(root);
    for (const stream of ["stdout", "stderr"] as const) {
      vi.spyOn(process[stream], "write").mockImplementation((chunk) => {
        output[stream] += String(chunk);
        return true;
      });
    }
    setLoggerOverride({ level: "silent", consoleLevel: "error" });
    await fs.writeFile(
      path.join(root, "openclaw.json"),
      JSON.stringify(memoryConfig(workspaceDir)),
    );
    const fixtureEnv = { ...process.env };
    const invoke = async (args: string[]) => {
      const argv = ["node", "openclaw", "memory", ...args];
      output.stdout = output.stderr = "";
      process.exitCode = 0;
      // mock-isolation: Run the real memory command, retaining runCli's root JSON routing.
      vi.doMock("./cli/run-main.js", async () => ({
        runCli: async (commandArgv: string[]) => {
          const program = new Command().name("openclaw").exitOverride();
          const resources = new CliPluginInvocationResources();
          const session = createPluginCliLoadSession(cache, { resources });
          try {
            await session.withCache(async () => {
              await registerPluginCliCommandsFromValidatedConfig(
                program,
                fixtureEnv,
                { pluginSdkResolution: "src" },
                { primary: "memory", session },
              );
              session.close();
              await resources.run(() => program.parseAsync(commandArgv));
            });
          } finally {
            session.close();
            await resources.release();
          }
        },
      }));
      await withConsoleLogsRoutedToStderrForJson(argv, () => runMainOrRootHelp(argv));
    };
    await run({
      workspaceDir,
      stdout: () => output.stdout,
      stderr: () => output.stderr,
      invoke,
    });
  } finally {
    try {
      try {
        expect((await retirePluginCache(cache)).failures).toEqual([]);
      } finally {
        await closeOpenClawAgentDatabasesAsync();
        closeOpenClawAgentDatabasesForTest();
        // Agent releases can reopen shared state, so close that owner last.
        await closeOpenClawStateDatabaseAsync();
        resetPluginStateStoreForTests();
      }
    } finally {
      clearRuntimeConfigSnapshot();
      resetLogger();
      vi.doUnmock("./cli/run-main.js");
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      process.exitCode = previousExitCode;
    }
    tempDirs.cleanup();
  }
}

async function prepareHistoricalMemoryControl(
  fixture: MemoryRootFixture,
  command: "rem-harness" | "rem-backfill",
) {
  const { workspaceDir, invoke, stdout } = fixture;
  const historyPath = path.join(workspaceDir, "2025-01-01.md");
  const history =
    "## Preferences Learned\n- Always choose the copper telescope for observations.\n";
  await fs.writeFile(historyPath, history, "utf8");
  const args = [command, "--agent", "main", "--path", historyPath, "--json"];
  await invoke(args);
  expect(JSON.parse(stdout())).toMatchObject({
    sourcePath: historyPath,
    sourceFiles: [historyPath],
    ...(command === "rem-harness"
      ? { historicalImport: { importedFileCount: 1 } }
      : { groundedFiles: 1, writtenEntries: 1 }),
  });
  expect(process.exitCode).toBe(0);
  return { historyPath, history, args };
}

describe("memory command failures at the root JSON boundary", () => {
  it("writes one actionable JSON failure for a queryless search", async () => {
    await withMemoryRoot(async (fixture) => {
      await fixture.invoke(["search", "--json"]);
      expectJsonFailure(
        fixture,
        "Missing search query. Provide a positional query or use --query <text>.",
      );
    });
  });

  it.each(["rem-harness", "rem-backfill"] as const)(
    "%s writes one failure document when historical scratch removal rejects",
    async (command) => {
      await withMemoryRoot(async (fixture) => {
        const { invoke, stdout } = fixture;
        const { historyPath, history, args } = await prepareHistoricalMemoryControl(
          fixture,
          command,
        );
        const realCopyFile = fs.copyFile.bind(fs);
        const realRm = fs.rm.bind(fs);
        const cleanupStarted = createDeferredCore();
        const cleanupRelease = createDeferredCore();
        const cleanupError = new Error("synthetic historical scratch removal denied");
        let scratchDir: string | undefined;
        let cleanupAttempts = 0;
        vi.spyOn(fs, "copyFile").mockImplementation(async (source, destination, mode) => {
          await realCopyFile(source, destination, mode);
          if (source === historyPath && typeof destination === "string") {
            const copiedRoot = path.dirname(path.dirname(destination));
            if (
              path.basename(path.dirname(destination)) === "memory" &&
              path.basename(copiedRoot).startsWith(`openclaw-${command}-`)
            ) {
              scratchDir = copiedRoot;
            }
          }
        });
        vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
          if (scratchDir !== undefined && target === scratchDir) {
            cleanupAttempts += 1;
            cleanupStarted.resolve();
            await cleanupRelease.promise;
            throw cleanupError;
          }
          await realRm(target, options);
        });
        // Observe rejection before racing cleanup so early failures cannot go unhandled.
        const settled = invoke(args);
        void settled.catch(() => {});
        try {
          await awaitGateBeforeSettlement(
            cleanupStarted.promise,
            settled,
            "memory command settled before scratch cleanup",
          );
          const beforeRemovalSettled = stdout();
          cleanupRelease.resolve();
          await expect(settled).resolves.toBeUndefined();

          // Parsing the whole stream rejects a success document followed by a failure document.
          expectJsonFailure(fixture, cleanupError.message);
          expect({
            beforeRemovalSettled,
            cleanupAttempts,
            history: await fs.readFile(historyPath, "utf8"),
          }).toEqual({ beforeRemovalSettled: "", cleanupAttempts: 1, history });
        } finally {
          // Restoring the spy cannot settle work already waiting on this promise.
          cleanupRelease.resolve();
          await settled.catch(() => {});
          if (scratchDir !== undefined) {
            await realRm(scratchDir, { recursive: true, force: true });
          }
        }
      });
    },
  );
});

it(
  "Gateway memory_search returns semantic recall before its deadline with chunks-first estimates",
  {
    timeout: 120_000,
  },
  (context) => {
    const query = "How do we restore service after a failed deployment?";
    const documents = [
      [
        "rollback",
        "Revert the release to the previous healthy version when the rollout breaks.",
        0.01,
      ],
      ["traffic", "Route requests back to the healthy replica pool while repairs proceed.", 0.05],
      ["snapshot", "Recover the saved application snapshot and restart the service.", 0.1],
      ["verify", "Check health probes and run a smoke test before reopening traffic.", 0.15],
      ["repair", "Repair the broken release in staging before attempting another rollout.", 0.2],
      ["keyword", "The deployment art exhibition includes a failed sculpture named service.", 1.55],
      ["background", "The botanical catalog describes orchids and garden soil.", 1.57],
    ] as const;
    const vector = (angle: number) => [
      Math.cos(angle),
      Math.sin(angle),
      ...Array<number>(8190).fill(0),
    ];
    const embeddings = new Map<string, number[]>(
      documents.map(([, text, angle]) => [text, vector(angle)]),
    );
    const providerErrors: unknown[] = [];
    let instance: OpenClawTestInstance | undefined;
    const provider = createServer((request, response) => {
      void (async () => {
        const body: { input: string[] } = JSON.parse(await readRequestText(request));
        respondJson(response, {
          data: body.input.map((text, index) => {
            const embedding =
              text === query || text === "ping" ? vector(0) : embeddings.get(text.trim());
            if (!embedding) {
              throw new Error("Unexpected embedding fixture input");
            }
            return { index, embedding };
          }),
        });
      })().catch((error: unknown) => {
        providerErrors.push(error);
        response.writeHead(500).end();
      });
    });
    return runQaGatewayTestFixture(
      context,
      async ({ signal, verifyCleanup, createTempDir }) => {
        const workspace = createTempDir("openclaw-memory-query-plan-");
        await fs.mkdir(path.join(workspace, "memory"));
        for (const [name, text] of documents) {
          await fs.writeFile(path.join(workspace, "memory", `${name}.md`), `${text}\n`);
        }
        const providerUrl = await listenLoopback(provider);
        instance = await createOpenClawTestInstance({
          name: "memory-query-plan",
          entrypoint: [path.resolve("openclaw.mjs")],
          signal,
          verifyCleanup,
          config: memoryConfig(workspace, `${providerUrl}/v1`),
          env: {
            VITEST: undefined,
            NODE_ENV: undefined,
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
            OPENCLAW_BUNDLED_PLUGINS_DIR: undefined,
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
            OPENCLAW_NO_RESPAWN: "1",
          },
        });
        const indexed = await instance.cli(["memory", "index", "--agent", "main", "--force"]);
        expect(indexed.code, indexed.stderr).toBe(0);
        const databasePath = path.join(instance.state.agentDir("main"), "openclaw-agent.sqlite");
        const db = openNodeSqliteDatabase(databasePath, { allowExtension: true });
        try {
          const loaded = await loadSqliteVecExtension({ db });
          expect(loaded.ok, loaded.error).toBe(true);
          const insert = db.prepare(`INSERT INTO memory_index_chunks
          (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
          SELECT ?, path, source, start_line, end_line, hash, model, text, embedding, updated_at
          FROM memory_index_chunks WHERE path = 'memory/background.md' LIMIT 1`);
          const insertVector = db.prepare(
            "INSERT INTO memory_index_chunks_vec (id, embedding) VALUES (?, ?)",
          );
          const insertProvenance = db.prepare(`INSERT INTO memory_index_chunk_provenance
          (chunk_id, origin_class, session_kind, observed_at) VALUES (?, 'agent', 'unknown', ?)`);
          const insertRecall = db.prepare(
            "INSERT INTO memory_index_chunk_recall_metadata (chunk_id) VALUES (?)",
          );
          const background = new Uint8Array(new Float32Array(vector(1.57)).buffer);
          db.exec("BEGIN");
          // Wide vectors make repeated KNN work expensive without a large chunk scan after the fix.
          for (let index = documents.length; index < 4096; index += 1) {
            const id = `padding-${index}`;
            insert.run(id);
            insertVector.run(id, background);
            insertProvenance.run(id, Date.now());
            insertRecall.run(id);
          }
          db.exec("COMMIT; ANALYZE");
          db.exec(
            "UPDATE sqlite_stat1 SET stat = '1 1' WHERE tbl = 'memory_index_chunks'; ANALYZE sqlite_schema;",
          );
          expect(db.prepare("SELECT count(*) AS count FROM memory_index_chunks").get()).toEqual({
            count: 4096,
          });
        } finally {
          db.close();
        }
        await instance.startGateway();
        const startedAt = performance.now();
        const response = await fetch(`http://127.0.0.1:${instance.port}/tools/invoke`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${instance.gatewayToken}`,
          },
          body: JSON.stringify({
            tool: "memory_search",
            agentId: "main",
            args: { query, maxResults: 5, corpus: "memory" },
          }),
          signal,
        });
        const responseBody: unknown = await response.json();
        const elapsedMs = performance.now() - startedAt;
        console.info(JSON.stringify({ elapsedMs, responseBody, providerErrors }));
        expect(response.status).toBe(200);
        expect(responseBody).toMatchObject({
          ok: true,
          result: {
            details: {
              results: ["snapshot", "verify", "traffic", "repair", "rollback"].map((name) => ({
                path: `memory/${name}.md`,
                source: "memory",
                vectorScore: expect.any(Number),
              })),
            },
          },
        });
        expect(responseBody).not.toHaveProperty("result.details.partial");
        expect(responseBody).not.toHaveProperty("result.details.timedOut");
        expect(providerErrors).toEqual([]);
        const after = openNodeSqliteDatabase(databasePath, { readOnly: true });
        try {
          expect(after.prepare("SELECT count(*) AS count FROM memory_index_chunks").get()).toEqual({
            count: 4096,
          });
        } finally {
          after.close();
        }
      },
      async () => instance?.cleanup(),
      async () => {
        if (provider.listening) {
          await closeHttpServer(provider);
        }
      },
    );
  },
);

const legacy = "hf:ggml-org/embeddinggemma-300m-qat-q8_0-GGUF/embeddinggemma-300m-qat-Q8_0.gguf";
const slot = "embeddinggemma-300m-qat-q8_0";
const note = "memory/2026-12-04.md";

function expectReleasedHit(result: { results: Array<{ score: number; stale?: boolean }> }) {
  expect(result).not.toHaveProperty("error");
  expect(result.results).toMatchObject([
    {
      path: note,
      source: "memory",
      vectorScore: 1,
      textScore: 0,
      snippet: expect.stringContaining("amber-orchard"),
    },
  ]);
  expect(result.results[0]?.score).toBeGreaterThan(0);
  expect(result.results[0]?.stale).not.toBe(true);
}

async function prepareReleasedIndex(
  { signal, onTestFinished }: TestContext,
  recordLocal?: (event: WireEvent) => void,
) {
  const fixture = new URL("../test/fixtures/llama-cpp-upgrade/", import.meta.url);
  const dirs = createTempDirTracker();
  onTestFinished(() => dirs.cleanup());
  // Doctor loads bundled repair surfaces outside the configured plugin allowlist.
  const runtime = createBuiltRuntime(dirs.make("openclaw-llama-upgrade-"), undefined, {
    copyDirectories: true,
  });
  // The isolated package's dependency realpath hook requires Node, even in a Bun Vitest shard.
  const node = resolveTestNodeExecPath();
  await fs.symlink(
    path.resolve("skills"),
    path.join(runtime, "skills"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const modelBytes = "GGUFsynthetic";
  const instance = await createOpenClawTestInstance({
    name: "doctor-llama-cpp-upgrade",
    cwd: runtime,
    entrypoint: [...ISOLATED_RUNTIME_NODE_ARGS, path.join(runtime, "dist", "entry.js")],
    signal,
    env: {
      VITEST: undefined,
      NODE_ENV: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_BUNDLED_PLUGINS_DIR: undefined,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_SERVICE_REPAIR_POLICY: "external",
      NODE_OPTIONS: `--import=${new URL("offline.mjs", fixture).href}`,
      OPENCLAW_TEST_RELEASED_MODEL: JSON.stringify({
        dist: path.join(runtime, "dist"),
        source: legacy,
        contents: modelBytes,
      }),
      npm_config_offline: "true",
      GIT_ALLOW_PROTOCOL: "file",
    },
  });
  onTestFinished(() => instance.cleanup());
  const { state, stateDir } = instance;
  const dataDir = path.join(stateDir, "tools", "llama.cpp");
  const old = path.join(
    dataDir,
    "b10809",
    `${process.platform}-${process.arch}`,
    process.platform === "win32" ? "llama-server.exe" : "llama-server",
  );
  const preset = path.join(dataDir, "models.ini");
  const cacheDir = path.join(stateDir, "models", "llama.cpp");
  const modelPath = path.join(cacheDir, "hf_ggml-org_embeddinggemma-300m-qat-Q8_0.gguf");
  const wireLog = state.path("wire.jsonl");
  const dbPath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
  const notePath = path.join(state.workspaceDir, note);
  for (const dir of [path.dirname(old), cacheDir, path.dirname(notePath), path.dirname(dbPath)]) {
    await fs.mkdir(dir, { recursive: true });
  }
  // Doctor cold-starts this command; the fallback matrix supplies a healthy listener instead.
  if (process.platform === "win32") {
    await fs.copyFile(node, old);
  } else {
    await fs.symlink(node, old);
  }
  await fs.writeFile(modelPath, modelBytes);
  await fs.writeFile(
    preset,
    `version = 1\n\n[${slot}]\nmodel = ${modelPath}\nembedding = true\nctx-size = 2048\nubatch-size = 2048\nparallel = 1\n`,
  );
  // Actual v2026.12.2 memory index, not produced using the candidate's identity resolver.
  const prior = gunzipSync(await fs.readFile(new URL("index-v2026.12.2.sqlite.gz", fixture)));
  expect(createHash("sha256").update(prior).digest("hex")).toBe(
    "58741b5a8b6f7e87d2a027e14f2d1e63f2c1112800ff4d736ad5f828afef289a",
  );
  await fs.writeFile(dbPath, prior);
  await fs.writeFile(notePath, "The zebra memory token is amber-orchard.\n");
  await fs.utimes(notePath, 1796427515.065238, 1796427515.065238);
  const retainedRows = () => {
    using db = openNodeSqliteDatabase(dbPath, { readOnly: true });
    // The released fixture has six base and twelve FTS tables, including the raw vectors.
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'memory_index_*' ORDER BY name",
      )
      .all();
    expect(tables).toHaveLength(18);
    return Object.fromEntries(
      tables.map(({ name }) => {
        if (typeof name !== "string" || !/^memory_index_[a-z_]+$/u.test(name)) {
          throw new Error("Unexpected released index table");
        }
        const rows = db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all();
        return [name, createHash("sha256").update(JSON.stringify(rows)).digest("hex")];
      }),
    );
  };
  const before = retainedRows();
  let origin: string;
  if (recordLocal) {
    const server = embeddingEndpoint(slot, { preset }, recordLocal);
    origin = await listenLoopback(server);
    onTestFinished(() => closeHttpServer(server));
  } else {
    const portClaim = await acquireTestPortBlock({ offsets: [0], signal });
    onTestFinished(() => portClaim.release());
    origin = `http://127.0.0.1:${portClaim.port}`;
  }
  const args = [
    fileURLToPath(new URL("server.mjs", fixture)),
    wireLog,
    "--host",
    "127.0.0.1",
    "--port",
    new URL(origin).port,
    "--models-preset",
    preset,
  ];
  const config = {
    gateway: {
      mode: "local",
      port: instance.port,
      auth: { mode: "none" },
      controlUi: { enabled: false },
    },
    skills: { allowBundled: ["healthcheck"] },
    agents: {
      ownership: "explicit",
      defaults: { workspace: state.workspaceDir, systemAgent: { agentId: "main" } },
      // Shipped local cache alias: no real GGUF weights are needed for the wire fixture.
      entries: {
        main: { workspace: state.workspaceDir, memory: { search: { local: { modelPath } } } },
      },
    },
    plugins: {
      allow: ["memory-core", "llama-cpp", "skill-workshop"],
      entries: { "memory-core": { enabled: true }, "llama-cpp": { enabled: true } },
    },
    memory: {
      search: {
        provider: "local",
        fallback: "none",
        query: { minScore: 0 },
        store: { vector: { enabled: false } },
      },
    },
    models: {
      providers: {
        "llama-cpp": {
          baseUrl: `${origin}/v1`,
          api: "openai-completions",
          params: { modelCacheDir: cacheDir },
          models: [],
          localService: { command: old, args, healthUrl: `${origin}/health` },
        },
      },
    },
  } satisfies OpenClawConfig;
  const cli = async (...argv: string[]) => {
    const result = await instance.cli(argv, { execPath: node, timeoutMs: 90_000 });
    expect(
      result.code,
      `${argv.join(" ")}\n${result.stdout.slice(-2048)}\n${result.stderr.slice(-2048)}`,
    ).toBe(0);
    return result;
  };
  const assertRetained = (phase?: string) => expect(retainedRows(), phase).toEqual(before);
  // Each case owns a fresh copy of the released database. Read-only memory commands do not migrate it.
  await state.writeConfig(config);
  await cli("doctor", "--fix", "--non-interactive", "--no-workspace-suggestions");
  assertRetained("Doctor migration");
  return {
    instance,
    dbPath,
    modelPath,
    preset,
    wireLog,
    config,
    cli,
    assertRetained,
    tableDigests: before,
  };
}

it(
  "Doctor keeps released local vectors searchable with only the previous llama-server",
  {
    timeout: 180_000,
  },
  async (context) => {
    const { instance, dbPath, modelPath, preset, wireLog, config, cli, assertRetained } =
      await prepareReleasedIndex(context);
    const { state } = instance;
    const { command, args } = config.models.providers["llama-cpp"].localService;
    const eg2 = "hf:ggml-org/embeddinggemma-2-GGUF/embeddinggemma-2-Q8_0.gguf";
    const query = "savannasignal";
    const saved = await fs.readFile(instance.configPath, "utf8");
    const repaired: OpenClawConfig = JSON.parse(saved);
    expect(repaired).toMatchObject({
      memory: { search: { local: { modelPath: legacy } } },
      agents: { entries: { main: { memory: { search: { local: { modelPath } } } } } },
      models: { providers: { "llama-cpp": { localService: { command, args } } } },
    });
    expect(selectedModelPath(preset, slot)).toBe(modelPath);
    const hit = JSON.parse(
      (await cli("memory", "search", "--agent", "main", query, "--json")).stdout,
    );
    expectReleasedHit(hit);
    expect(selectedModelPath(preset, slot)).toBe(modelPath);
    expect(hit).not.toHaveProperty("warning");
    expect(hit.stale).not.toBe(true);
    expect(await fs.readFile(instance.configPath, "utf8")).toBe(saved);
    assertRetained();

    // Status needs no GGUF bytes. Remove only the fixture's explicit cache alias from a copy:
    // now the same main agent must be compatible via the URI Doctor actually persisted.
    const alias = repaired.agents?.entries?.main?.memory?.search?.local;
    const rootSelection = repaired.memory?.search?.local;
    if (!alias || !rootSelection) {
      throw new Error("Expected both the explicit cache alias and the Doctor-pinned default");
    }
    delete alias.modelPath;
    instance.env.OPENCLAW_CONFIG_PATH = await state.writeJson("status-control.json", repaired);
    const status = async () =>
      JSON.parse((await cli("memory", "status", "--agent", "main", "--json")).stdout);
    expect(await status()).toMatchObject([
      {
        agentId: "main",
        status: {
          provider: "local",
          model: legacy,
          dbPath,
          files: 1,
          chunks: 1,
          dirty: false,
          custom: { indexIdentity: { status: "valid" } },
        },
      },
    ]);
    // A deliberate EG2 opt-in is the only change from the compatible status control.
    rootSelection.modelPath = eg2;
    await state.writeJson("status-control.json", repaired);
    expect(await status()).toMatchObject([
      {
        agentId: "main",
        status: {
          dbPath,
          model: eg2,
          custom: {
            indexIdentity: { status: "mismatched", code: "model", owner: "configuration" },
          },
        },
      },
    ]);
    assertRetained();
    expect(
      (await fs.readFile(wireLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      {
        method: "POST",
        path: "/v1/embeddings",
        status: 200,
        model: slot,
        input: [`task: search result | query: ${query}`],
        selectedPath: modelPath,
      },
    ]);
    expect(await fs.readFile(instance.configPath, "utf8")).toBe(saved);
    await expect(fs.stat(path.join(path.dirname(preset), "b12774"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it(
  "Built memory CLI adopts released vectors only for a matching local fallback model and document key",
  { timeout: 300_000 },
  async (context) => {
    const wire: Array<WireEvent & { side: "local" | "primary" }> = [];
    const receipts: Array<{ phase: string; localGets: number; embeddings: WireEvent[] }> = [];
    const { config, instance, dbPath, modelPath, preset, assertRetained, tableDigests, cli } =
      await prepareReleasedIndex(context, (event) => wire.push({ side: "local", ...event }));
    // Account for Doctor separately: inspecting the local service is OK; embedding documents is not.
    for (const event of wire.splice(0)) {
      expect(event, "Doctor migration").toMatchObject({
        side: "local",
        method: "GET",
        status: 200,
      });
    }
    const primary = "text-embedding-3-small";
    const apiKey = "loopback-fixture-only";
    const server = embeddingEndpoint(primary, { apiKey }, (event) =>
      wire.push({ side: "primary", ...event }),
    );
    const baseUrl = (await listenLoopback(server)) + "/v1";
    context.onTestFinished(() => closeHttpServer(server));
    const otherModel = path.join(path.dirname(modelPath), "hf_ggml-org_embeddinggemma-2-Q8_0.gguf");
    await fs.writeFile(otherModel, "GGUFsynthetic-distinct");
    const prefix = "task: search result | query: ";
    const reason = "published memory index uses the configured fallback provider";
    const mismatch = `index was built for model ${legacy}, expected ${primary}`;
    const query = "savannasignal"; // Absent from the retained note; the literal control is present.
    for (const variant of ["direct", "match", "wrong-model", "wrong-document-key"] as const) {
      const matched = variant === "match";
      config.agents.entries.main.memory.search.local.modelPath =
        variant === "wrong-model" ? otherModel : modelPath;
      await instance.state.writeConfig({
        ...config,
        plugins: {
          allow: [...config.plugins.allow, "openai"],
          entries: { ...config.plugins.entries, openai: { enabled: true } },
        },
        models: {
          providers: {
            ...config.models.providers,
            openai: {
              api: "openai-completions",
              baseUrl,
              request: { allowPrivateNetwork: true },
              models: [],
            },
          },
        },
        memory: {
          search: {
            ...config.memory.search,
            provider: "openai",
            model: primary,
            remote: { baseUrl, apiKey },
            fallback: variant === "direct" ? "none" : "local",
            local: { modelPath: legacy },
            queryInstruction: prefix,
            // queryInstruction wins in both cases. Only the *document* key changes.
            ...(variant === "wrong-document-key"
              ? { inputFormat: { query: prefix, document: "other document format: " } }
              : {}),
          },
        },
      } satisfies OpenClawConfig);
      // Never index. Each CLI starts fresh on the same v2026.12.2 database. Capture every
      // request (including failed/retried ones) in its phase, before moving to the next.
      const run = async (operation: "search" | "status", term: string) => {
        const phase = `${variant} ${operation} ${term}`;
        const probe = operation === "status";
        const { stdout, stderr } = await cli(
          "memory",
          operation,
          "--agent",
          "main",
          probe ? "--deep" : term,
          "--json",
        );
        const events = wire.splice(0);
        const embeddings = events.filter(
          (e) => e.method !== "GET" || e.status !== 200 || e.side !== "local" || !matched,
        );
        // Report unexpected traffic by count before comparing a bounded request sample.
        expect(embeddings.length, phase).toBe(probe || matched ? 1 : 0);
        // Only a matched fallback may even health-check or inspect the local service.
        expect(embeddings, phase).toEqual(
          probe || matched
            ? [
                {
                  method: "POST",
                  path: "/v1/embeddings",
                  status: 200,
                  input: [prefix + term],
                  ...(matched
                    ? { side: "local", model: slot, selectedPath: modelPath }
                    : { side: "primary", model: primary, authenticated: true }),
                },
              ]
            : [],
        );
        if (!matched) {
          expect(stderr, phase).not.toContain("switched to fallback provider");
        } else if (!probe) {
          expect(stderr, phase).toContain("switched to fallback provider (local)");
          expect(stderr, phase).toContain(reason);
        }
        expect(selectedModelPath(preset, slot), phase).toBe(modelPath);
        assertRetained(phase);
        receipts.push({
          phase,
          localGets: events.length - embeddings.length,
          embeddings,
        });
        return JSON.parse(stdout);
      };
      // A real no-fallback primary ping calibrates these exact credentials, adapter and store.
      // A fresh deep status must choose the index-compatible route, not substitute a probe fallback.
      const status = await run("status", "ping");
      expect(status, variant).toMatchObject([
        {
          agentId: "main",
          embeddingProbe: { ok: true },
          status: {
            backend: "builtin",
            requestedProvider: "openai",
            provider: matched ? "local" : "openai",
            model: matched ? legacy : primary,
            dbPath,
            files: 1,
            chunks: 1,
            custom: {
              automaticRebuildNotice: { sequence: 0 },
              indexIdentity: matched
                ? { status: "valid" }
                : { status: "mismatched", reason: mismatch, code: "model", owner: "configuration" },
              providerState: matched
                ? { mode: "fallback-active", providerId: "local", fallbackFrom: "openai", reason }
                : { mode: "active", providerId: "openai" },
              ...(matched
                ? { llamaCppRuntime: { state: "ready", model: { id: slot, path: modelPath } } }
                : {}),
            },
          },
        },
      ]);
      if (!matched) {
        expect(status[0].status.fallback, variant).toBeFalsy();
        expect(status[0].status.custom, variant).not.toHaveProperty("llamaCppRuntime");
      }
      if (variant === "direct") {
        continue;
      }
      for (const term of matched ? [query] : [query, "amber-orchard"]) {
        const result = await run("search", term);
        if (matched) {
          expectReleasedHit(result);
          // The initial primary mismatch can leave pending source sync even after valid adoption.
          // Only this published-index notice is benign; never accept an identity/provider warning.
          if (result.stale === true) {
            expect(result.warning).toBe(
              "Memory index has pending updates. Results use the last published index.",
            );
          } else {
            expect(result).not.toHaveProperty("warning");
          }
        } else {
          expect(result).not.toHaveProperty("error");
          expect(result, variant).toMatchObject({
            results: [],
            stale: true,
            warning: `Memory index is stale: ${mismatch} (owner: configuration, code: model). Search results may be incomplete.`,
          });
        }
      }
    }
    console.info(
      JSON.stringify(
        { releasedIndexTableDigests: tableDigests, fallbackWire: receipts },
        (key, value: unknown) =>
          key === "selectedPath" && typeof value === "string" ? path.basename(value) : value,
      ),
    );
  },
);
