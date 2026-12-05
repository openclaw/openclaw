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
import { describe, expect, it, vi } from "vitest";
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

it(
  "Doctor keeps released local vectors searchable with only the previous llama-server",
  {
    timeout: 180_000,
  },
  async ({ signal, onTestFinished }) => {
    const legacy =
      "hf:ggml-org/embeddinggemma-300m-qat-q8_0-GGUF/embeddinggemma-300m-qat-Q8_0.gguf";
    const eg2 = "hf:ggml-org/embeddinggemma-2-GGUF/embeddinggemma-2-Q8_0.gguf";
    const slot = "embeddinggemma-300m-qat-q8_0";
    const query = "savannasignal";
    const note = "memory/2026-12-04.md";
    const fixture = new URL("../test/fixtures/llama-cpp-upgrade/", import.meta.url);
    const dirs = createTempDirTracker();
    onTestFinished(() => dirs.cleanup());
    const runtime = createBuiltRuntime(dirs.make("openclaw-llama-upgrade-"), undefined, {
      emptyExtensions: true,
    });
    // Bundle trust requires physical containment in the private package, not symlinks out of it.
    for (const id of ["llama-cpp", "memory-core", "skill-workshop"]) {
      const plugin = path.join("dist", "extensions", id);
      await fs.cp(path.resolve(plugin), path.join(runtime, plugin), {
        recursive: true,
        mode: fs.constants.COPYFILE_FICLONE,
      });
    }
    await fs.symlink(
      path.resolve("skills"),
      path.join(runtime, "skills"),
      process.platform === "win32" ? "junction" : "dir",
    );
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
        npm_config_offline: "true",
        GIT_ALLOW_PROTOCOL: "file",
      },
    });
    onTestFinished(() => instance.cleanup());
    const portClaim = await acquireTestPortBlock({ offsets: [0], signal });
    onTestFinished(() => portClaim.release());
    const origin = `http://127.0.0.1:${portClaim.port}`;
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
    // The real service owner must spawn this command (no pre-started healthy server).
    if (process.platform === "win32") {
      await fs.copyFile(process.execPath, old);
    } else {
      await fs.symlink(process.execPath, old);
    }
    await fs.writeFile(modelPath, "GGUFsynthetic");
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
      // Include row IDs, source hashes, complete embedding BLOBs and publication revision.
      const rows = [
        "sources",
        "chunks",
        "chunk_provenance",
        "chunk_recall_metadata",
        "meta",
        "state",
      ].map((table) => db.prepare(`SELECT * FROM memory_index_${table} ORDER BY 1`).all());
      return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    };
    const before = retainedRows();
    const args = [
      fileURLToPath(new URL("server.mjs", fixture)),
      wireLog,
      "--host",
      "127.0.0.1",
      "--port",
      String(portClaim.port),
      "--models-preset",
      preset,
    ];
    await state.writeConfig({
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
    } satisfies OpenClawConfig);
    const cli = async (...argv: string[]) => {
      const result = await instance.cli(argv, { timeoutMs: 90_000 });
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
      return result.stdout;
    };
    await cli("doctor", "--fix", "--non-interactive", "--no-workspace-suggestions");
    const saved = await fs.readFile(instance.configPath, "utf8");
    const repaired: OpenClawConfig = JSON.parse(saved);
    expect(repaired).toMatchObject({
      memory: { search: { local: { modelPath: legacy } } },
      agents: { entries: { main: { memory: { search: { local: { modelPath } } } } } },
      models: { providers: { "llama-cpp": { localService: { command: old, args } } } },
    });
    expect(retainedRows()).toBe(before);
    const hit = JSON.parse(await cli("memory", "search", "--agent", "main", query, "--json"));
    expect(hit.results).toMatchObject([
      {
        path: note,
        source: "memory",
        vectorScore: 1,
        textScore: 0,
        snippet: expect.stringContaining("amber-orchard"),
      },
    ]);
    expect(hit.results[0].score).toBeGreaterThan(0);
    expect(hit.results[0].stale).not.toBe(true);
    expect(hit.stale).not.toBe(true);
    expect(await fs.readFile(instance.configPath, "utf8")).toBe(saved);
    expect(retainedRows()).toBe(before);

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
      JSON.parse(await cli("memory", "status", "--agent", "main", "--json"));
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
    expect(retainedRows()).toBe(before);
    expect(
      (await fs.readFile(wireLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { path: "/v1/embeddings", model: slot, input: [`task: search result | query: ${query}`] },
    ]);
    expect(await fs.readFile(instance.configPath, "utf8")).toBe(saved);
    await expect(fs.stat(path.join(dataDir, "b12774"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);
