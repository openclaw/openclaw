import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import inspector from "node:inspector/promises";
import net from "node:net";
import os from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

type ChunkedMod = typeof import("../../extensions/matrix/src/matrix/chunked-state.js");
type ServerStartMod = typeof import("../../src/gateway/server-start.js");
type PluginRuntimeMod = typeof import("../../src/plugins/runtime.js");
type ScopeMod = typeof import("../../src/plugins/plugin-instance-scope.js");
type StateDbMod = typeof import("../../src/state/openclaw-state-db.js");
type CryptoMod = typeof import("../../extensions/matrix/src/matrix/crypto-state-store.js");
type SyncMod = typeof import("../../extensions/matrix/src/matrix/client/file-sync-store.js");

type WorkloadName = "ascii-1mb" | "ascii-4mb" | "mixed-utf8-1mb" | "mixed-utf8-4mb";
type ProfileWorkload = "ascii-4mb" | "mixed-utf8-4mb";
type ProfileTarget = "crypto-publish" | "sync-flush";

type WorkerRequestPayload =
  | { op: "round"; workload: WorkloadName; round: number; isWarmup: boolean }
  | {
      op: "profile";
      target: ProfileTarget;
      workload: ProfileWorkload;
      iterations: number;
    }
  | { op: "shutdown" };

type WorkerRequest = WorkerRequestPayload & { id: number };

type WorkerRoundResult = {
  utf8Bytes: number;
  cryptoChunks: number;
  publishMs: number;
  directCryptoChunkMs: number;
  restoreMs: number;
  cryptoSha256: string;
  syncUtf8Bytes: number;
  syncChunks: number;
  flushMs: number;
  directSyncChunkMs: number;
  reloadMs: number;
  syncSha256: string;
};

type CpuProfileSummary = {
  profiledOperation: string;
  totalSamples: number;
  totalDurationMs: number;
  chunkerInclusiveSamples: number;
  chunkerInclusivePct: number;
  buckets: Record<string, { selfSamples: number; selfPct: number }>;
};

type WorkerResponse =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: string };

const MAX_BYTES = 24_000;
const MAX_CHUNKS = 9_999;
const WORKER_READY_PREFIX = "MATRIX_GATEWAY_WORKER_READY ";
const WORKER_RESPONSE_PREFIX = "MATRIX_GATEWAY_WORKER_RESP ";
const WORKER_SHUTDOWN_TIMEOUT_MS = 5_000;
const WORKER_KILL_WAIT_MS = 1_500;
const CHUNKER_FUNCTIONS = new Set(["chunkMatrixStateJson", "pushChunk"]);

const ASCII_UNIT = JSON.stringify({
  room: "!room0000:example.org",
  sender: "@alice:example.org",
  session: "megolm-session-0123456789abcdef",
  payload: "abcdefghijklmnopqrstuvwxyz0123456789".repeat(4),
});
const UTF8_UNIT = JSON.stringify({
  room: "!room-utf8:example.org",
  sender: "@user:example.org",
  body: `Status update: café naïve 日本語 🦞🚀✅ ${"abcdefghij".repeat(12)}`,
});

const CLEAN_WORKER_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TZ",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
] as const;

const CLEAN_PNPM_ENV_KEYS = new Set([
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "CI",
  "COREPACK_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "npm_config_store_dir",
  "pnpm_config_store_dir",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
]);

function roundMs(value: number): number {
  return Number(value.toFixed(3));
}

function summarizeSamples(samples: number[]) {
  const sorted = [...samples].toSorted((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const p95 = sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]!;
  return {
    medianMs: roundMs(median),
    p95Ms: roundMs(p95),
    minMs: roundMs(sorted[0]!),
    maxMs: roundMs(sorted[sorted.length - 1]!),
  };
}

function readHostLoad() {
  const loadavg = os.loadavg().map((value) => Number(value.toFixed(2)));
  let procLoadavg: string | undefined;
  try {
    procLoadavg = readFileSync("/proc/loadavg", "utf8").trim();
  } catch {
    procLoadavg = undefined;
  }
  return { loadavg, ...(procLoadavg ? { procLoadavg } : {}) };
}

function makeChangedCryptoSnapshot(workload: WorkloadName, round: number): string {
  const isUtf8 = workload.startsWith("mixed-utf8");
  const targetBytes = workload.endsWith("4mb") ? 4_000_000 : 1_000_000;
  const unit = isUtf8 ? UTF8_UNIT : ASCII_UNIT;
  const repeats = Math.ceil(targetBytes / Buffer.byteLength(unit, "utf8"));
  const entries = Array.from({ length: repeats }, (_, index) =>
    index === 0 ? `gen-${round}:${unit}` : `${index}:${unit}`,
  );
  return JSON.stringify({
    version: 1,
    generation: round,
    databases: [{ name: "matrix-js-sdk:crypto", objectStores: { sessions: entries } }],
  });
}

function makeChangedSyncResponse(workload: WorkloadName, round: number): Record<string, unknown> {
  const isUtf8 = workload.startsWith("mixed-utf8");
  const targetBytes = workload.endsWith("4mb") ? 4_000_000 : 1_000_000;
  const unit = isUtf8 ? UTF8_UNIT : ASCII_UNIT;
  const repeats = Math.ceil(targetBytes / Buffer.byteLength(unit, "utf8"));
  const roomEvents = Array.from({ length: repeats }, (_, index) => ({
    type: "m.room.message",
    event_id: `$ev_${round}_${index}`,
    sender: "@synthetic:example.test",
    origin_server_ts: 1_700_000_000_000 + round * 10_000 + index,
    content: { msgtype: "m.text", body: index === 0 ? `gen-${round}:${unit}` : unit },
  }));
  return {
    next_batch: `s_batch_${round}`,
    rooms: {
      join: {
        "!synthetic:example.test": {
          state: { events: [] },
          timeline: { events: roomEvents, limited: true, prev_batch: `p_${round}` },
          ephemeral: { events: [] },
          account_data: { events: [] },
          unread_notifications: {},
          summary: {},
        },
      },
      invite: {},
      leave: {},
      knock: {},
    },
    account_data: { events: [] },
  };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => rejectPort(new Error("failed to reserve loopback port")));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? rejectPort(error) : resolvePort(port)));
    });
  });
}

function normalizeProfileFramePath(url: string): string | null {
  if (!url || url.startsWith("node:")) {
    return null;
  }
  const withoutQuery = url.split("?", 1)[0] ?? url;
  if (withoutQuery.startsWith("file://")) {
    try {
      return resolve(fileURLToPath(withoutQuery));
    } catch {
      return null;
    }
  }
  if (withoutQuery.startsWith("/")) {
    return resolve(withoutQuery);
  }
  return null;
}

function classifyProfileNode(params: {
  url: string;
  functionName: string;
  chunkedStatePath: string;
  harnessPath: string;
}): string {
  const { url, functionName, chunkedStatePath, harnessPath } = params;
  if (functionName === "(idle)" || functionName === "(program)") {
    return "idleOrNativeWait";
  }
  if (functionName === "(garbage collector)") {
    return "gc";
  }
  const framePath = normalizeProfileFramePath(url);
  if (framePath === harnessPath) {
    return "harness";
  }
  if (framePath === chunkedStatePath) {
    return CHUNKER_FUNCTIONS.has(functionName) ? "chunker" : "sqliteAndStorage";
  }
  if (
    url.includes("crypto-state-store") ||
    url.includes("file-sync-store") ||
    url.includes("sqlite") ||
    url.includes("plugin-state") ||
    url.includes("openclaw-state-db") ||
    functionName.includes("sqlite")
  ) {
    return "sqliteAndStorage";
  }
  return "other";
}

function summarizeCpuProfile(
  profile: {
    nodes: Array<{
      id: number;
      children?: number[];
      callFrame: { url: string; functionName: string };
    }>;
    samples?: number[];
    startTime: number;
    endTime: number;
  },
  params: { profiledOperation: string; chunkedStatePath: string; harnessPath: string },
): CpuProfileSummary {
  const nodeById = new Map(profile.nodes.map((node) => [node.id, node]));
  const parentById = new Map<number, number>();
  for (const node of profile.nodes) {
    for (const childId of node.children ?? []) {
      parentById.set(childId, node.id);
    }
  }
  const isInsideChunker = (nodeId: number): boolean => {
    let cursor: number | undefined = nodeId;
    while (cursor !== undefined) {
      const node = nodeById.get(cursor);
      if (
        node &&
        normalizeProfileFramePath(node.callFrame.url) === params.chunkedStatePath &&
        CHUNKER_FUNCTIONS.has(node.callFrame.functionName)
      ) {
        return true;
      }
      cursor = parentById.get(cursor);
    }
    return false;
  };
  const counts = new Map<string, number>();
  const samples = profile.samples ?? [];
  let chunkerInclusiveSamples = 0;
  for (const sampleId of samples) {
    const node = nodeById.get(sampleId);
    const bucket = node
      ? classifyProfileNode({
          url: node.callFrame.url,
          functionName: node.callFrame.functionName,
          chunkedStatePath: params.chunkedStatePath,
          harnessPath: params.harnessPath,
        })
      : "other";
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    if (isInsideChunker(sampleId)) {
      chunkerInclusiveSamples += 1;
    }
  }
  const totalSamples = samples.length;
  const buckets: Record<string, { selfSamples: number; selfPct: number }> = {};
  for (const [name, selfSamples] of [...counts.entries()].toSorted((a, b) => b[1] - a[1])) {
    buckets[name] = {
      selfSamples,
      selfPct: totalSamples > 0 ? Number(((selfSamples / totalSamples) * 100).toFixed(3)) : 0,
    };
  }
  return {
    profiledOperation: params.profiledOperation,
    totalSamples,
    totalDurationMs: roundMs((profile.endTime - profile.startTime) / 1000),
    chunkerInclusiveSamples,
    chunkerInclusivePct:
      totalSamples > 0 ? Number(((chunkerInclusiveSamples / totalSamples) * 100).toFixed(3)) : 0,
    buckets,
  };
}

function buildCleanWorkerEnv(params: {
  stateDir: string;
  configPath: string;
  checkoutRoot: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CLEAN_WORKER_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (process.env.PATH) {
    env.PATH = process.env.PATH;
  }
  env.OPENCLAW_STATE_DIR = params.stateDir;
  env.OPENCLAW_CONFIG_PATH = params.configPath;
  env.OPENCLAW_DISABLE_BUNDLED_PLUGINS = "0";
  env.OPENCLAW_BUNDLED_PLUGINS_DIR = resolve(params.checkoutRoot, "extensions");
  env.OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR = "1";
  env.OPENCLAW_SKIP_CHANNELS = "1";
  env.OPENCLAW_SKIP_CRON = "1";
  env.NO_PROXY = "127.0.0.1,localhost,::1";
  env.no_proxy = "127.0.0.1,localhost,::1";
  return env;
}

function buildCleanPnpmInstallEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CLEAN_PNPM_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (process.env.PATH) {
    const delimiter = process.platform === "win32" ? ";" : ":";
    env.PATH = process.env.PATH.split(delimiter)
      .filter((entry) => !entry.includes("node_modules"))
      .join(delimiter);
  }
  return env;
}

function removeBenchmarkWorktree(repoRoot: string, worktreePath: string): void {
  try {
    execFileSync("git", ["-C", repoRoot, "worktree", "remove", "--force", worktreePath], {
      stdio: "pipe",
    });
    return;
  } catch {}
  rmSync(worktreePath, { recursive: true, force: true });
  const expectedGitDir = resolve(worktreePath, ".git");
  try {
    const commonDirRaw = execFileSync(
      "git",
      ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    const worktreesMetaDir = join(commonDirRaw, "worktrees");
    if (existsSync(worktreesMetaDir)) {
      for (const entry of readdirSync(worktreesMetaDir)) {
        const entryDir = join(worktreesMetaDir, entry);
        const gitdirPath = join(entryDir, "gitdir");
        if (!existsSync(gitdirPath)) {
          continue;
        }
        const registeredPath = resolve(readFileSync(gitdirPath, "utf8").trim());
        if (registeredPath === expectedGitDir) {
          rmSync(entryDir, { recursive: true, force: true });
          return;
        }
      }
    }
  } catch {}
  process.stderr.write(
    `Failed to remove benchmark worktree registration automatically; clean up path: ${worktreePath}\n`,
  );
}

async function runGatewayWorker(params: {
  variant: "baseline" | "candidate";
  checkoutRoot: string;
}): Promise<void> {
  assert.equal(
    process.env.OPENCLAW_SKIP_CHANNELS,
    "1",
    "benchmark worker must run with OPENCLAW_SKIP_CHANNELS=1",
  );
  assert(
    !process.env.MATRIX_HOMESERVER &&
      !process.env.MATRIX_ACCESS_TOKEN &&
      !process.env.MATRIX_PASSWORD,
    "benchmark worker must not inherit Matrix credentials",
  );
  const checkoutRoot = resolve(params.checkoutRoot);
  const load = <T>(relPath: string): Promise<T> =>
    import(pathToFileURL(resolve(checkoutRoot, relPath)).href) as Promise<T>;
  const chunkedStatePath = resolve(checkoutRoot, "extensions/matrix/src/matrix/chunked-state.ts");
  const harnessPath = resolve(fileURLToPath(import.meta.url));

  const chunkedMod = await load<ChunkedMod>("extensions/matrix/src/matrix/chunked-state.ts");
  const chunkerSource = chunkedMod.chunkMatrixStateJson.toString();
  if (params.variant === "baseline") {
    assert(
      chunkerSource.includes("codePointAt") && !chunkerSource.includes("Buffer.byteLength"),
      "baseline worker must load pre-PR codePointAt chunkMatrixStateJson from baseline checkout",
    );
  } else {
    assert(
      chunkerSource.includes("Buffer.byteLength"),
      "candidate worker must load fast-path Buffer.byteLength chunkMatrixStateJson",
    );
  }

  const { startGatewayServerCore } = await load<ServerStartMod>("src/gateway/server-start.ts");
  const { getActivePluginRegistry } = await load<PluginRuntimeMod>("src/plugins/runtime.ts");
  const { getPluginInstance } = await load<ScopeMod>("src/plugins/plugin-instance-scope.ts");
  const stateDb = await load<StateDbMod>("src/state/openclaw-state-db.ts");
  const cryptoStore = await load<CryptoMod>("extensions/matrix/src/matrix/crypto-state-store.ts");
  const syncMod = await load<SyncMod>("extensions/matrix/src/matrix/client/file-sync-store.ts");
  const { closeOpenClawStateDatabaseAsync } = stateDb;
  const { readMatrixIdbSnapshotJson, writeMatrixIdbSnapshotJson } = cryptoStore;
  const { SqliteBackedMatrixSyncStore } = syncMod;

  const port = await reserveLoopbackPort();
  const gateway = await startGatewayServerCore(port, {
    bind: "loopback",
    controlUiEnabled: false,
    openAiChatCompletionsEnabled: false,
  });
  await gateway.startupSettled;

  const registry = getActivePluginRegistry();
  assert(registry !== null, "expected active plugin registry");
  const matrixRecord = registry.plugins.find((plugin) => plugin.id === "matrix");
  assert(
    matrixRecord?.status === "loaded",
    `expected loaded matrix plugin, got ${matrixRecord?.status}`,
  );
  const matrixInstance = getPluginInstance(matrixRecord);
  assert(matrixInstance !== undefined, "expected live matrix plugin instance");

  const cryptoRootDir = join(process.env.OPENCLAW_STATE_DIR!, "matrix-crypto-bench");
  const syncRootDir = join(process.env.OPENCLAW_STATE_DIR!, "matrix-sync-bench");
  mkdirSync(cryptoRootDir, { recursive: true });
  mkdirSync(syncRootDir, { recursive: true });

  const runInMatrixScope = async <T>(fn: () => Promise<T>): Promise<T> =>
    await matrixInstance.runInRegistry(registry, fn);

  const sendResponse = (response: WorkerResponse) => {
    process.stdout.write(`${WORKER_RESPONSE_PREFIX}${JSON.stringify(response)}\n`);
  };

  process.stdout.write(
    `${WORKER_READY_PREFIX}${JSON.stringify({
      variant: params.variant,
      pluginStatus: matrixRecord.status,
      chunkerMode: params.variant === "baseline" ? "codePointAt" : "byteLength-fast-path",
      channelsSkipped: process.env.OPENCLAW_SKIP_CHANNELS === "1",
    })}\n`,
  );

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const req = JSON.parse(trimmed) as WorkerRequest;
      if (req.op === "shutdown") {
        sendResponse({ id: req.id, ok: true, data: { closed: true } });
        break;
      }
      try {
        if (req.op === "round") {
          const data = await runInMatrixScope(async (): Promise<WorkerRoundResult> => {
            const workloadCryptoDir = join(cryptoRootDir, req.workload);
            const workloadSyncDir = join(syncRootDir, req.workload);
            mkdirSync(workloadCryptoDir, { recursive: true });
            mkdirSync(workloadSyncDir, { recursive: true });

            const snapshotJson = makeChangedCryptoSnapshot(req.workload, req.round);
            const utf8Bytes = Buffer.byteLength(snapshotJson, "utf8");
            const expectedCryptoSha256 = sha256Hex(snapshotJson);

            const chunkStart = performance.now();
            const cryptoChunks = chunkedMod.chunkMatrixStateJson(
              snapshotJson,
              MAX_BYTES,
              MAX_CHUNKS,
              "limit",
            );
            const directCryptoChunkMs = performance.now() - chunkStart;

            const publishStart = performance.now();
            await writeMatrixIdbSnapshotJson({
              storageRootDir: workloadCryptoDir,
              snapshotJson,
              databaseCount: 1,
            });
            const publishMs = performance.now() - publishStart;

            const restoreStart = performance.now();
            const restoredJson = await readMatrixIdbSnapshotJson(workloadCryptoDir);
            const restoreMs = performance.now() - restoreStart;
            assert(restoredJson !== null, "expected restored crypto snapshot");
            const cryptoSha256 = sha256Hex(restoredJson);
            assert.equal(cryptoSha256, expectedCryptoSha256, "crypto snapshot SHA-256 mismatch");

            const syncResponse = makeChangedSyncResponse(req.workload, req.round);
            const syncStore = await SqliteBackedMatrixSyncStore.create(workloadSyncDir);
            const flushStart = performance.now();
            await syncStore.setSyncData(syncResponse as never);
            await syncStore.flush();
            const flushMs = performance.now() - flushStart;

            const savedSync = await syncStore.getSavedSync();
            assert(savedSync !== null, "expected saved sync before reload");
            const roomsData = savedSync.roomsData as unknown as Record<string, unknown>;
            const expectedSyncNormalized = {
              nextBatch: savedSync.nextBatch,
              accountData: savedSync.accountData,
              roomsData: {
                join: roomsData.join ?? {},
                invite: roomsData.invite ?? {},
                leave: roomsData.leave ?? {},
                knock: roomsData.knock ?? {},
              },
            };
            const expectedSyncJson = JSON.stringify(expectedSyncNormalized);
            const syncUtf8Bytes = Buffer.byteLength(expectedSyncJson, "utf8");
            const expectedSyncSha256 = sha256Hex(expectedSyncJson);

            const syncChunkStart = performance.now();
            const syncChunks = chunkedMod.chunkMatrixStateJson(
              expectedSyncJson,
              MAX_BYTES,
              MAX_CHUNKS,
              "limit",
            );
            const directSyncChunkMs = performance.now() - syncChunkStart;

            const reloadStart = performance.now();
            const reloadedStore = await SqliteBackedMatrixSyncStore.create(workloadSyncDir);
            const reloadedSync = await reloadedStore.getSavedSync();
            const reloadMs = performance.now() - reloadStart;
            assert(reloadedSync !== null, "expected reloaded sync cache");
            const syncSha256 = sha256Hex(JSON.stringify(reloadedSync));
            assert.equal(syncSha256, expectedSyncSha256, "sync cache SHA-256 mismatch");

            return {
              utf8Bytes,
              cryptoChunks: cryptoChunks.length,
              publishMs,
              directCryptoChunkMs,
              restoreMs,
              cryptoSha256,
              syncUtf8Bytes,
              syncChunks: syncChunks.length,
              flushMs,
              directSyncChunkMs,
              reloadMs,
              syncSha256,
            };
          });
          sendResponse({ id: req.id, ok: true, data });
        } else if (req.op === "profile") {
          const data = await runInMatrixScope(async (): Promise<CpuProfileSummary> => {
            const session = new inspector.Session();
            session.connect();
            try {
              if (req.target === "crypto-publish") {
                const profileCryptoDir = join(cryptoRootDir, `profile-${req.workload}`);
                mkdirSync(profileCryptoDir, { recursive: true });
                const snapshots = Array.from({ length: req.iterations }, (_, index) =>
                  makeChangedCryptoSnapshot(req.workload, 10_000 + index),
                );
                await session.post("Profiler.enable");
                await session.post("Profiler.setSamplingInterval", { interval: 100 });
                await session.post("Profiler.start");
                for (const snapshotJson of snapshots) {
                  await writeMatrixIdbSnapshotJson({
                    storageRootDir: profileCryptoDir,
                    snapshotJson,
                    databaseCount: 1,
                  });
                }
                const { profile } = await session.post("Profiler.stop");
                return summarizeCpuProfile(profile, {
                  profiledOperation: "writeMatrixIdbSnapshotJson (crypto-publish-only)",
                  chunkedStatePath,
                  harnessPath,
                });
              }

              const profileSyncDir = join(syncRootDir, `profile-${req.workload}`);
              mkdirSync(profileSyncDir, { recursive: true });
              const syncPayloads = Array.from({ length: req.iterations }, (_, index) =>
                makeChangedSyncResponse(req.workload, 20_000 + index),
              );
              const syncStore = await SqliteBackedMatrixSyncStore.create(profileSyncDir);
              await session.post("Profiler.enable");
              await session.post("Profiler.setSamplingInterval", { interval: 100 });
              await session.post("Profiler.start");
              for (const syncResponse of syncPayloads) {
                await syncStore.setSyncData(syncResponse as never);
                await syncStore.flush();
              }
              const { profile } = await session.post("Profiler.stop");
              return summarizeCpuProfile(profile, {
                profiledOperation: "SqliteBackedMatrixSyncStore.flush (sync-flush-only)",
                chunkedStatePath,
                harnessPath,
              });
            } finally {
              session.disconnect();
            }
          });
          sendResponse({ id: req.id, ok: true, data });
        }
      } catch (error) {
        sendResponse({
          id: req.id,
          ok: false,
          error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
        });
      }
    }
  } finally {
    rl.close();
    await gateway.close({ reason: "matrix chunked-state gateway benchmark complete" });
    await closeOpenClawStateDatabaseAsync();
  }
}

class GatewayWorkerClient {
  private readonly child: ChildProcess;
  private readonly stateDir: string;
  private readonly rl: Interface;
  private readonly exitPromise: Promise<void>;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private nextId = 1;
  private closed = false;
  private exited = false;
  private terminalError: Error | undefined;
  private readonly stderrChunks: string[] = [];

  private constructor(child: ChildProcess, stateDir: string, rl: Interface) {
    this.child = child;
    this.stateDir = stateDir;
    this.rl = rl;
    let resolveExit!: () => void;
    this.exitPromise = new Promise<void>((resolveDone) => {
      resolveExit = resolveDone;
    });
    const settleTerminal = (error: Error) => {
      if (this.exited) {
        return;
      }
      this.exited = true;
      this.terminalError = error;
      this.rl.close();
      for (const waiter of this.pending.values()) {
        waiter.reject(error);
      }
      this.pending.clear();
      resolveExit();
    };
    this.child.stdin?.on("error", (error) => {
      settleTerminal(new Error(`Gateway worker stdin failed: ${error.message}`));
    });
    this.child.once("error", (error) => {
      settleTerminal(new Error(`Gateway worker failed to spawn: ${error.message}`));
    });
    this.child.once("exit", (code, signal) => {
      const stderrTail = this.stderrChunks.join("").slice(-2000);
      settleTerminal(new Error(`Gateway worker exited (${code}/${signal}): ${stderrTail}`));
    });
  }

  private isTerminal(): boolean {
    return (
      this.exited ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null ||
      this.child.killed ||
      !this.child.stdin ||
      this.child.stdin.destroyed ||
      !this.child.stdin.writable
    );
  }

  static async spawn(params: {
    variant: "baseline" | "candidate";
    checkoutRoot: string;
    scriptPath: string;
  }): Promise<GatewayWorkerClient> {
    const stateDir = mkdtempSync(join(os.tmpdir(), `openclaw-matrix-gw-${params.variant}-`));
    let child: ChildProcess | undefined;
    let rl: Interface | undefined;
    try {
      const configPath = join(stateDir, "openclaw.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          gateway: {
            mode: "local",
            bind: "loopback",
            auth: { mode: "token", token: "synthetic-bench-token" },
          },
          channels: {
            matrix: { enabled: true },
          },
          plugins: {
            enabled: true,
            allow: ["matrix"],
            entries: {
              matrix: { enabled: true },
            },
            slots: { memory: "none" },
          },
          cron: { enabled: false },
        }),
        "utf8",
      );

      const checkoutRoot = resolve(params.checkoutRoot);
      const tsxPath = resolve(checkoutRoot, "scripts/tsx.mjs");
      child = spawn(
        process.execPath,
        [
          "--import",
          tsxPath,
          params.scriptPath,
          "--gateway-worker",
          "--variant",
          params.variant,
          "--checkout-root",
          checkoutRoot,
        ],
        {
          cwd: checkoutRoot,
          env: buildCleanWorkerEnv({ stateDir, configPath, checkoutRoot }),
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      const client = new GatewayWorkerClient(child, stateDir, rl);
      child.stderr?.on("data", (chunk: Buffer) => {
        client.stderrChunks.push(chunk.toString("utf8"));
      });

      await new Promise<void>((resolveReady, rejectReady) => {
        let ready = false;
        rl!.on("line", (line) => {
          if (!ready && line.startsWith(WORKER_READY_PREFIX)) {
            ready = true;
            resolveReady();
            return;
          }
          if (line.startsWith(WORKER_RESPONSE_PREFIX)) {
            const resp = JSON.parse(line.slice(WORKER_RESPONSE_PREFIX.length)) as WorkerResponse;
            const waiter = client.pending.get(resp.id);
            if (waiter) {
              client.pending.delete(resp.id);
              if (resp.ok) {
                waiter.resolve(resp.data);
              } else {
                waiter.reject(new Error(resp.error));
              }
            }
          }
        });
        void client.exitPromise.then(() => {
          if (!ready) {
            rejectReady(
              client.terminalError ??
                new Error(`Gateway worker (${params.variant}) exited before ready`),
            );
          }
        });
      });

      return client;
    } catch (error) {
      rl?.close();
      if (child && child.exitCode === null && child.signalCode === null && !child.killed) {
        child.kill("SIGKILL");
        await new Promise<void>((resolveExit) => {
          const timer = setTimeout(resolveExit, WORKER_KILL_WAIT_MS);
          child!.once("exit", () => {
            clearTimeout(timer);
            resolveExit();
          });
        });
      }
      rmSync(stateDir, { recursive: true, force: true });
      throw error;
    }
  }

  async request<T>(payload: WorkerRequestPayload): Promise<T> {
    if (this.isTerminal()) {
      throw this.terminalError ?? new Error("Gateway worker is no longer running");
    }
    const id = this.nextId++;
    const message: WorkerRequest = { id, ...payload };
    return await new Promise<T>((resolveReq, rejectReq) => {
      this.pending.set(id, {
        resolve: (value) => resolveReq(value as T),
        reject: rejectReq,
      });
      this.child.stdin!.write(`${JSON.stringify(message)}\n`, (error) => {
        if (!error) {
          return;
        }
        const waiter = this.pending.get(id);
        if (waiter) {
          this.pending.delete(id);
          waiter.reject(error);
        }
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      if (!this.isTerminal()) {
        let timedOut = false;
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<void>((resolveTimeout) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            resolveTimeout();
          }, WORKER_SHUTDOWN_TIMEOUT_MS);
        });
        const gracefulShutdown = this.request({ op: "shutdown" })
          .catch(() => {})
          .then(() => this.exitPromise);
        await Promise.race([gracefulShutdown, timeoutPromise]);
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        if (
          timedOut &&
          !this.exited &&
          this.child.exitCode === null &&
          this.child.signalCode === null
        ) {
          this.child.kill("SIGKILL");
          await Promise.race([
            this.exitPromise,
            new Promise<void>((resolveKill) => setTimeout(resolveKill, WORKER_KILL_WAIT_MS)),
          ]);
        }
      }
    } finally {
      this.rl.close();
      rmSync(this.stateDir, { recursive: true, force: true });
    }
  }
}

async function runInterleavedGatewayBenchmark(params: {
  rounds: number;
  warmup: number;
  profileIterations: number;
  baselineRoot?: string;
  baselineRef?: string;
}): Promise<void> {
  const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const scriptPath = fileURLToPath(import.meta.url);
  const cleanups: Array<() => Promise<void> | void> = [];
  const workers: GatewayWorkerClient[] = [];

  try {
    let baselineCheckoutRoot: string;
    let baselineSource: string;

    if (params.baselineRoot) {
      baselineCheckoutRoot = resolve(params.baselineRoot);
      baselineSource = "baseline-root";
    } else {
      const ref = params.baselineRef ?? "upstream/main";
      const tempBaselineWorktree = mkdtempSync(join(os.tmpdir(), "openclaw-matrix-perf-base-wt-"));
      cleanups.push(() => {
        removeBenchmarkWorktree(repoRoot, tempBaselineWorktree);
      });
      execFileSync(
        "git",
        ["-C", repoRoot, "worktree", "add", "--detach", tempBaselineWorktree, ref],
        { stdio: "pipe" },
      );
      if (!existsSync(join(tempBaselineWorktree, "node_modules"))) {
        execFileSync("pnpm", ["install", "--frozen-lockfile"], {
          cwd: tempBaselineWorktree,
          env: buildCleanPnpmInstallEnv(),
          stdio: "pipe",
        });
      }
      baselineCheckoutRoot = tempBaselineWorktree;
      baselineSource = `git:${ref}`;
    }

    cleanups.push(async () => {
      await Promise.allSettled(workers.map((worker) => worker.close()));
    });

    const hostLoadStart = readHostLoad();
    const spawnResults = await Promise.allSettled([
      GatewayWorkerClient.spawn({
        variant: "baseline",
        checkoutRoot: baselineCheckoutRoot,
        scriptPath,
      }).then((worker) => {
        workers.push(worker);
        return worker;
      }),
      GatewayWorkerClient.spawn({
        variant: "candidate",
        checkoutRoot: repoRoot,
        scriptPath,
      }).then((worker) => {
        workers.push(worker);
        return worker;
      }),
    ]);

    const failedSpawn = spawnResults.find((result) => result.status === "rejected");
    if (failedSpawn && failedSpawn.status === "rejected") {
      throw failedSpawn.reason;
    }
    const baselineWorker = (spawnResults[0] as PromiseFulfilledResult<GatewayWorkerClient>).value;
    const candidateWorker = (spawnResults[1] as PromiseFulfilledResult<GatewayWorkerClient>).value;

    const cryptoPublishAsciiBase = await baselineWorker.request<CpuProfileSummary>({
      op: "profile",
      target: "crypto-publish",
      workload: "ascii-4mb",
      iterations: params.profileIterations,
    });
    const cryptoPublishAsciiCand = await candidateWorker.request<CpuProfileSummary>({
      op: "profile",
      target: "crypto-publish",
      workload: "ascii-4mb",
      iterations: params.profileIterations,
    });
    const cryptoPublishUtf8Cand = await candidateWorker.request<CpuProfileSummary>({
      op: "profile",
      target: "crypto-publish",
      workload: "mixed-utf8-4mb",
      iterations: params.profileIterations,
    });
    const cryptoPublishUtf8Base = await baselineWorker.request<CpuProfileSummary>({
      op: "profile",
      target: "crypto-publish",
      workload: "mixed-utf8-4mb",
      iterations: params.profileIterations,
    });

    const syncFlushAsciiBase = await baselineWorker.request<CpuProfileSummary>({
      op: "profile",
      target: "sync-flush",
      workload: "ascii-4mb",
      iterations: params.profileIterations,
    });
    const syncFlushAsciiCand = await candidateWorker.request<CpuProfileSummary>({
      op: "profile",
      target: "sync-flush",
      workload: "ascii-4mb",
      iterations: params.profileIterations,
    });
    const syncFlushUtf8Cand = await candidateWorker.request<CpuProfileSummary>({
      op: "profile",
      target: "sync-flush",
      workload: "mixed-utf8-4mb",
      iterations: params.profileIterations,
    });
    const syncFlushUtf8Base = await baselineWorker.request<CpuProfileSummary>({
      op: "profile",
      target: "sync-flush",
      workload: "mixed-utf8-4mb",
      iterations: params.profileIterations,
    });

    const workloadNames: WorkloadName[] = [
      "ascii-1mb",
      "ascii-4mb",
      "mixed-utf8-1mb",
      "mixed-utf8-4mb",
    ];
    const cryptoSnapshotFlow = [];
    const syncCacheFlow = [];

    for (const workload of workloadNames) {
      const loadBefore = readHostLoad();
      for (let w = 0; w < params.warmup; w += 1) {
        if (w % 2 === 0) {
          await baselineWorker.request<WorkerRoundResult>({
            op: "round",
            workload,
            round: w,
            isWarmup: true,
          });
          await candidateWorker.request<WorkerRoundResult>({
            op: "round",
            workload,
            round: w,
            isWarmup: true,
          });
        } else {
          await candidateWorker.request<WorkerRoundResult>({
            op: "round",
            workload,
            round: w,
            isWarmup: true,
          });
          await baselineWorker.request<WorkerRoundResult>({
            op: "round",
            workload,
            round: w,
            isWarmup: true,
          });
        }
      }

      const basePublish: number[] = [];
      const candPublish: number[] = [];
      const baseDirectCryptoChunk: number[] = [];
      const candDirectCryptoChunk: number[] = [];
      const baseRestore: number[] = [];
      const candRestore: number[] = [];

      const baseFlush: number[] = [];
      const candFlush: number[] = [];
      const baseDirectSyncChunk: number[] = [];
      const candDirectSyncChunk: number[] = [];
      const baseReload: number[] = [];
      const candReload: number[] = [];

      let utf8Bytes = 0;
      let cryptoChunks = 0;
      let cryptoSha256Prefix = "";
      let syncUtf8Bytes = 0;
      let syncChunks = 0;
      let syncSha256Prefix = "";

      for (let round = 0; round < params.rounds; round += 1) {
        const gen = params.warmup + round;
        let baseRes: WorkerRoundResult;
        let candRes: WorkerRoundResult;
        if (round % 2 === 0) {
          baseRes = await baselineWorker.request<WorkerRoundResult>({
            op: "round",
            workload,
            round: gen,
            isWarmup: false,
          });
          candRes = await candidateWorker.request<WorkerRoundResult>({
            op: "round",
            workload,
            round: gen,
            isWarmup: false,
          });
        } else {
          candRes = await candidateWorker.request<WorkerRoundResult>({
            op: "round",
            workload,
            round: gen,
            isWarmup: false,
          });
          baseRes = await baselineWorker.request<WorkerRoundResult>({
            op: "round",
            workload,
            round: gen,
            isWarmup: false,
          });
        }
        assert.equal(
          candRes.cryptoSha256,
          baseRes.cryptoSha256,
          `crypto SHA-256 mismatch between baseline and candidate on ${workload} round ${round}`,
        );
        assert.equal(
          candRes.syncSha256,
          baseRes.syncSha256,
          `sync SHA-256 mismatch between baseline and candidate on ${workload} round ${round}`,
        );
        assert.equal(candRes.cryptoChunks, baseRes.cryptoChunks);
        assert.equal(candRes.syncChunks, baseRes.syncChunks);

        utf8Bytes = candRes.utf8Bytes;
        cryptoChunks = candRes.cryptoChunks;
        cryptoSha256Prefix = candRes.cryptoSha256.slice(0, 16);
        syncUtf8Bytes = candRes.syncUtf8Bytes;
        syncChunks = candRes.syncChunks;
        syncSha256Prefix = candRes.syncSha256.slice(0, 16);

        basePublish.push(baseRes.publishMs);
        candPublish.push(candRes.publishMs);
        baseDirectCryptoChunk.push(baseRes.directCryptoChunkMs);
        candDirectCryptoChunk.push(candRes.directCryptoChunkMs);
        baseRestore.push(baseRes.restoreMs);
        candRestore.push(candRes.restoreMs);

        baseFlush.push(baseRes.flushMs);
        candFlush.push(candRes.flushMs);
        baseDirectSyncChunk.push(baseRes.directSyncChunkMs);
        candDirectSyncChunk.push(candRes.directSyncChunkMs);
        baseReload.push(baseRes.reloadMs);
        candReload.push(candRes.reloadMs);
      }

      const loadAfter = readHostLoad();
      const baseCryptoChunkStats = summarizeSamples(baseDirectCryptoChunk);
      const candCryptoChunkStats = summarizeSamples(candDirectCryptoChunk);
      const baseSyncChunkStats = summarizeSamples(baseDirectSyncChunk);
      const candSyncChunkStats = summarizeSamples(candDirectSyncChunk);

      cryptoSnapshotFlow.push({
        workload,
        utf8Bytes,
        chunks: cryptoChunks,
        sha256MatchedAllRounds: true,
        sampleSha256Prefix: cryptoSha256Prefix,
        hostLoadBefore: loadBefore.loadavg,
        hostLoadAfter: loadAfter.loadavg,
        baseline: {
          publish: summarizeSamples(basePublish),
          publishRoundMs: basePublish.map(roundMs),
          directChunk: baseCryptoChunkStats,
          restore: summarizeSamples(baseRestore),
        },
        candidate: {
          publish: summarizeSamples(candPublish),
          publishRoundMs: candPublish.map(roundMs),
          directChunk: candCryptoChunkStats,
          restore: summarizeSamples(candRestore),
        },
        directChunkMedianSpeedup: Number(
          (baseCryptoChunkStats.medianMs / Math.max(candCryptoChunkStats.medianMs, 0.001)).toFixed(
            2,
          ),
        ),
      });

      syncCacheFlow.push({
        workload,
        utf8Bytes: syncUtf8Bytes,
        chunks: syncChunks,
        sha256MatchedAllRounds: true,
        sampleSha256Prefix: syncSha256Prefix,
        hostLoadBefore: loadBefore.loadavg,
        hostLoadAfter: loadAfter.loadavg,
        baseline: {
          flush: summarizeSamples(baseFlush),
          flushRoundMs: baseFlush.map(roundMs),
          directChunk: baseSyncChunkStats,
          reload: summarizeSamples(baseReload),
        },
        candidate: {
          flush: summarizeSamples(candFlush),
          flushRoundMs: candFlush.map(roundMs),
          directChunk: candSyncChunkStats,
          reload: summarizeSamples(candReload),
        },
        directChunkMedianSpeedup: Number(
          (baseSyncChunkStats.medianMs / Math.max(candSyncChunkStats.medianMs, 0.001)).toFixed(2),
        ),
      });
    }

    const hostLoadEnd = readHostLoad();
    console.log(
      JSON.stringify({
        mode: "isolated-gateway-interleaved-abab",
        baselineSource,
        env: {
          node: process.version,
          platform: `${os.platform()}/${os.arch()}`,
          cpu: os.cpus()[0]?.model ?? "unknown",
          cores: os.cpus().length,
          hostLoadStart,
          hostLoadEnd,
        },
        protocol: {
          interleaving: "ABBA-alternating",
          warmupRounds: params.warmup,
          measuredRounds: params.rounds,
          profileIterations: params.profileIterations,
          maxBytes: MAX_BYTES,
          maxChunks: MAX_CHUNKS,
          channelsSuppressed: true,
        },
        cryptoSnapshotFlow,
        syncCacheFlow,
        cpuHotPathProfiles: {
          cryptoPublishOnly: {
            profiledOperation: "writeMatrixIdbSnapshotJson (crypto-publish-only)",
            ascii4mb: { baseline: cryptoPublishAsciiBase, candidate: cryptoPublishAsciiCand },
            mixedUtf84mb: { baseline: cryptoPublishUtf8Base, candidate: cryptoPublishUtf8Cand },
          },
          syncFlushOnly: {
            profiledOperation: "SqliteBackedMatrixSyncStore.flush (sync-flush-only)",
            ascii4mb: { baseline: syncFlushAsciiBase, candidate: syncFlushAsciiCand },
            mixedUtf84mb: { baseline: syncFlushUtf8Base, candidate: syncFlushUtf8Cand },
          },
        },
      }),
    );
  } finally {
    for (const cleanup of cleanups.toReversed()) {
      try {
        await cleanup();
      } catch {}
    }
  }
}

const { values } = parseArgs({
  options: {
    gateway: { type: "boolean", default: true },
    "gateway-worker": { type: "boolean", default: false },
    variant: { type: "string" },
    "checkout-root": { type: "string" },
    "baseline-root": { type: "string" },
    "baseline-ref": { type: "string" },
    "profile-iterations": { type: "string", default: "5" },
    rounds: { type: "string" },
    warmup: { type: "string" },
  },
});

if (values["gateway-worker"]) {
  assert(values.variant === "baseline" || values.variant === "candidate");
  assert(typeof values["checkout-root"] === "string" && values["checkout-root"].length > 0);
  await runGatewayWorker({ variant: values.variant, checkoutRoot: values["checkout-root"] });
} else {
  const rounds = Number(values.rounds ?? "20");
  const warmup = Number(values.warmup ?? "3");
  const profileIterations = Number(values["profile-iterations"]);
  assert(Number.isSafeInteger(rounds) && rounds >= 5);
  assert(Number.isSafeInteger(warmup) && warmup >= 0);
  assert(Number.isSafeInteger(profileIterations) && profileIterations >= 1);
  await runInterleavedGatewayBenchmark({
    rounds,
    warmup,
    profileIterations,
    baselineRoot: values["baseline-root"],
    baselineRef: values["baseline-ref"],
  });
}
