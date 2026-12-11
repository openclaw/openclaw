import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { runNodeScript } from "../../../test/helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import {
  createCpuTrackedWorker,
  markWorkerRetirement,
  trackNativeWorkerForCpu,
} from "../../infra/worker-cpu.js";
import { diagnosticProfileEntrypoints } from "../../logging/diagnostic-profile-runtime.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createAgentSchemaInspectionWorker } from "../../state/openclaw-agent-schema-inspection-worker.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../../state/openclaw-schema-versions.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { gatewayRequest } from "../request-frame.test-support.js";
import { handleGatewayRequest } from "../server-methods.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import type { GatewayRequestOptions } from "./types.js";

const native = vi.hoisted(() => ({ write: vi.fn(), warn: vi.fn() }));
vi.mock("node:v8", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:v8")>()),
  writeHeapSnapshot: native.write,
  getHeapSpaceStatistics: () => [],
}));
// Mocked captures must not clear the test worker's own profiler state. Only the worker relay
// domain reaches a real session, because it addresses the real Worker under test.
vi.mock("node:inspector/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:inspector/promises")>();
  return {
    url: () => undefined,
    Session: class {
      relay?: InstanceType<typeof actual.Session>;
      connect() {}
      disconnect() {
        this.relay?.disconnect();
      }
      on(event: string, listener: (...args: unknown[]) => void) {
        return this.attachRelay().on(event, listener);
      }
      async post(method: string, params?: object) {
        if (method === "HeapProfiler.enable") {
          throw new Error("Inspector error -32601: HeapProfiler.enable is unavailable");
        }
        if (method.startsWith("NodeWorker.")) {
          return this.attachRelay().post(method as "NodeWorker.enable", params);
        }
      }
      attachRelay() {
        if (!this.relay) {
          this.relay = new actual.Session();
          this.relay.connect();
        }
        return this.relay;
      }
    },
  };
});
vi.mock("node:trace_events", () => ({ getEnabledCategories: () => undefined }));
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...original,
    createSubsystemLogger: (...args: Parameters<typeof original.createSubsystemLogger>) => {
      const logger = original.createSubsystemLogger(...args);
      return {
        ...logger,
        child: (...childArgs: Parameters<typeof logger.child>) => ({
          ...logger.child(...childArgs),
          warn: native.warn,
        }),
      };
    },
  };
});
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let stateDir: string;
let clock = 0;
const memory = process.memoryUsage();

async function request(
  options: {
    role?: string;
    scopes?: string[];
    params?: unknown;
    hasAuthority?: () => boolean;
  } = {},
) {
  const respond = vi.fn();
  const pending = handleGatewayRequest({
    req: gatewayRequest("heap-snapshot", "diagnostics.heapSnapshot", options.params),
    respond,
    client: {
      connId: "snapshot-client",
      connect: gatewayConnect(
        options.scopes ?? ["operator.admin"],
        { id: "test", version: "1", mode: "test" },
        1,
        options.role ?? "operator",
      ),
    } as GatewayRequestOptions["client"],
    isWebchatConnect: () => false,
    context: {
      getRuntimeConfig: () => ({}),
      logGateway: { warn: vi.fn() },
    } as unknown as GatewayRequestOptions["context"],
    hasCurrentClientAuthority: options.hasAuthority,
  });
  await pending;
  return respond;
}

function expectUnavailable(respond: Awaited<ReturnType<typeof request>>, reason: string) {
  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({
      code: "UNAVAILABLE",
      details: { reason, cleanupFailed: false },
    }),
  );
}

const workers = new Set<import("node:worker_threads").Worker>();

async function startWorker(source: string) {
  const worker = createCpuTrackedWorker(source, { eval: true });
  workers.add(worker);
  const message = await new Promise<unknown>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  return { worker, message };
}

async function diagnosticsFiles() {
  return fs.readdir(path.join(stateDir, "diagnostics")).catch(() => []);
}

function runSnapshotScript(source: string, ownerUrl: URL, signal: AbortSignal, executable: string) {
  const env: NodeJS.ProcessEnv = { OPENCLAW_STATE_DIR: stateDir };
  for (const key of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP"]) {
    if (process.env[key]) {
      env[key] = process.env[key];
    }
  }
  return runNodeScript(
    (workerArgv) => [...workerArgv(ownerUrl).slice(0, -1), "--input-type=module", "--eval", source],
    env,
    20_000,
    {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      signal,
      maxBuffer: 32768,
      requireProcessTreeExit: true,
      executable,
    },
  );
}

beforeEach(() => {
  stateDir = tempDirs.make("openclaw-heap-snapshot-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("NODE_OPTIONS", "");
  vi.stubEnv("NODE_V8_COVERAGE", "");
  vi.stubEnv("BUN_INSPECT", "");
  vi.stubEnv("BUN_INSPECT_CONNECT_TO", "");
  setActivePluginRegistry(createEmptyPluginRegistry());
  clock += 120_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.spyOn(process, "memoryUsage").mockReturnValue({ ...memory, heapUsed: 1024 });
  native.warn.mockReset();
  native.write.mockReset().mockImplementation((filename: string) => {
    expect(native.warn).toHaveBeenCalled();
    writeFileSync(filename, "fixture snapshot");
    clock += 25;
    return filename;
  });
});
afterEach(async () => {
  await Promise.all([...workers].map((worker) => worker.terminate()));
  workers.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

describe("diagnostics.heapSnapshot", () => {
  it.each([
    { role: "operator", scopes: ["operator.write"] },
    { role: "node", scopes: ["operator.admin"] },
  ])("rejects $role/$scopes before native work", async (options) => {
    const respond = await request(options);
    expect(native.write).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: options.role === "node" ? "INVALID_REQUEST" : "FORBIDDEN" }),
    );
  });

  it("rejects path-controlling params", async () => {
    const respond = await request({ params: { path: "/tmp/override" } });
    expect(native.write).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it("writes a native snapshot without enabling heap sampling, privately and with cooldown", async () => {
    const stat = fs.stat.bind(fs);
    // Model queued allocations running after native capture while metadata is awaited.
    vi.spyOn(fs, "stat").mockImplementation(async (...args) => {
      const result = await stat(...args);
      if (String(args[0]).endsWith(".heapsnapshot")) {
        vi.mocked(process.memoryUsage).mockReturnValue({ ...memory, heapUsed: 8192 });
      }
      return result;
    });
    const respond = await request({ params: { reason: "retention baseline" } });
    const result = respond.mock.calls[0]?.[1];
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        path: expect.stringMatching(/heap-.*\.heapsnapshot$/),
        sizeBytes: 16,
        heapUsedBefore: 1024,
        heapUsedAfter: 1024,
        elapsedMs: 25,
      },
      undefined,
    );
    expect(path.dirname(result.path)).toBe(path.join(stateDir, "diagnostics"));
    expect((await fs.stat(result.path)).mode & 0o777).toBe(0o600);
    expectUnavailable(await request(), "cooldown");
    expect(native.write).toHaveBeenCalledTimes(1);
  });

  it.each(["authority", "heap"])(
    "rechecks %s after awaited preparation and rejects overlap",
    async (guard) => {
      const entered = createDeferred();
      const release = createDeferred();
      const mkdir = fs.mkdir.bind(fs);
      vi.spyOn(fs, "mkdir").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return mkdir(...args);
      });
      let authorized = true;
      const first = request({ hasAuthority: () => authorized });
      await entered.promise;
      expectUnavailable(await request(), "busy");
      const { captureDiagnosticHeapProfile } =
        await import("../../logging/diagnostic-heap-profile.js");
      expect(
        await captureDiagnosticHeapProfile({
          durationMs: 1,
          signal: new AbortController().signal,
          hasAuthority: () => true,
        }),
      ).toMatchObject({ status: "unavailable", reason: "busy" });
      if (guard === "authority") {
        authorized = false;
      } else {
        vi.mocked(process.memoryUsage).mockReturnValue({ ...memory, heapUsed: 6 * 1024 ** 3 + 1 });
      }
      release.resolve();
      const respond = await first;
      expect(native.write).not.toHaveBeenCalled();
      expect(await fs.readdir(path.join(stateDir, "diagnostics"))).toEqual([]);
      if (guard === "authority") {
        expect(respond).not.toHaveBeenCalled();
      } else {
        expectUnavailable(respond, "heap-too-large");
      }
    },
  );

  it("removes partial captures and releases the lock after native failure", async () => {
    native.write.mockImplementationOnce((filename: string) => {
      writeFileSync(filename, "partial");
      throw new Error("disk full");
    });
    expectUnavailable(await request(), "capture-failed");
    expect(await fs.readdir(path.join(stateDir, "diagnostics"))).toEqual([]);
    clock += 60_001;
    expect(await request()).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ sizeBytes: 16 }),
      undefined,
    );
  });

  it("writes one direct worker's snapshot privately and with the shared cooldown", async () => {
    const { worker } = await startWorker(
      "const { parentPort } = require('node:worker_threads');" +
        "globalThis.marker = ['worker', 'retention', 'marker'].join('-');" +
        "setInterval(() => {}, 1000);" +
        "parentPort.postMessage('ready');",
    );
    const respond = await request({
      params: { threadId: worker.threadId, reason: "worker retention" },
    });
    const result = respond.mock.calls[0]?.[1];
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        path: expect.stringMatching(/heap-.*\.heapsnapshot$/),
        sizeBytes: expect.any(Number),
        threadId: worker.threadId,
        script: "other",
        heapUsedBefore: expect.any(Number),
        heapUsedAfter: expect.any(Number),
        elapsedMs: expect.any(Number),
      },
      undefined,
    );
    expect(native.write).not.toHaveBeenCalled();
    expect(native.warn).toHaveBeenCalledWith(
      expect.stringContaining("worker heap snapshot"),
      expect.objectContaining({ threadId: worker.threadId, reason: "worker retention" }),
    );
    expect(result.heapUsedBefore).toBeGreaterThan(0);
    expect(path.dirname(result.path)).toBe(path.join(stateDir, "diagnostics"));
    const metadata = await fs.stat(result.path);
    expect(metadata.size).toBe(result.sizeBytes);
    expect(metadata.mode & 0o777).toBe(0o600);
    const snapshot = JSON.parse(await fs.readFile(result.path, "utf8"));
    expect(snapshot.snapshot.node_count).toBeGreaterThan(0);
    expect(snapshot.strings).toContain("worker-retention-marker");
    expectUnavailable(await request({ params: { threadId: worker.threadId } }), "cooldown");
    expectUnavailable(await request(), "cooldown");
  });

  it.each(["unknown", "exited", "nested", "retiring", "virtual"])(
    "refuses a %s thread id without writing a file",
    async (kind) => {
      let threadId = 2_000_000_000;
      const virtual = {
        threadId: 2_000_000_001,
        cpuUsage: async () => process.cpuUsage(),
        getHeapStatistics: async () => {
          throw new Error("not used");
        },
        once: () => undefined,
      };
      if (kind === "virtual") {
        threadId = virtual.threadId;
        trackNativeWorkerForCpu(virtual, "virtual.worker.js");
      } else if (kind !== "unknown") {
        const { worker, message } = await startWorker(
          "const { parentPort, Worker } = require('node:worker_threads');" +
            (kind === "nested"
              ? "const nested = new Worker('setInterval(() => {}, 1000)', { eval: true });" +
                "nested.once('online', () => parentPort.postMessage(nested.threadId));"
              : "setInterval(() => {}, 1000); parentPort.postMessage(0);"),
        );
        threadId = kind === "nested" ? Number(message) : worker.threadId;
        if (kind === "exited") {
          await worker.terminate();
        } else if (kind === "retiring") {
          markWorkerRetirement(worker, "idle-expiry");
        }
      }
      const respond = await request({ params: { threadId } });
      virtual.threadId = -1;
      expectUnavailable(
        respond,
        kind === "retiring"
          ? "worker-retiring"
          : kind === "virtual"
            ? "unsupported"
            : "worker-not-found",
      );
      expect(await diagnosticsFiles()).toEqual([]);
      expect(await request()).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ sizeBytes: 16 }),
        undefined,
      );
    },
  );

  it.each([0, -1, 1.5, "1"])("rejects threadId %s", async (threadId) => {
    const respond = await request({ params: { threadId } });
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it.for([
    { name: "after a completed capture", cancelled: false },
    { name: "after a cancelled capture", cancelled: true },
  ])(
    "releases V8 object tracking in the captured worker $name",
    { timeout: 30_000 },
    async ({ cancelled }, { signal }) => {
      const ownerUrl = resolveRuntimeWorkerUrl(diagnosticProfileEntrypoints.snapshot);
      const workerSource = `
import { parentPort } from 'node:worker_threads';
import { Session } from 'node:inspector/promises';
globalThis.marker = { label: 'worker-retention-marker' };
const session = new Session();
session.connect();
let objectId;
parentPort.on('message', async () => {
  const { heapSnapshotObjectId } = await session.post('HeapProfiler.getHeapObjectId', { objectId });
  parentPort.postMessage(heapSnapshotObjectId);
});
setInterval(() => {}, 1000);
session.post('Runtime.evaluate', { expression: 'globalThis.marker' }).then((evaluated) => {
  objectId = evaluated.result.objectId;
  parentPort.postMessage('ready');
});
`;
      const source = `
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { captureDiagnosticHeapSnapshot } from ${JSON.stringify(ownerUrl.href)};
assert.equal(process.versions.bun, undefined, 'V8 tracking regression requires real Node');
const cancelled = ${JSON.stringify(cancelled)};
const diagnostics = path.join(process.env.OPENCLAW_STATE_DIR, 'diagnostics');
const worker = new Worker(${JSON.stringify(workerSource)}, { eval: true });
const reply = () => new Promise((resolve) => worker.once('message', resolve));
try {
  assert.equal(await reply(), 'ready');
  const check = async () => { const next = reply(); worker.postMessage('check'); return next; };
  assert.equal(await check(), '0');
  // Cancel as soon as the stream wrote bytes: the capture then stops before returning a result.
  const written = () => { try { return readdirSync(diagnostics).some((name) => statSync(path.join(diagnostics, name)).size > 0); } catch { return false; } };
  const outcome = await captureDiagnosticHeapSnapshot({
    threadId: worker.threadId,
    signal: new AbortController().signal,
    hasAuthority: () => !(cancelled && written()),
  });
  assert.equal(outcome.status, cancelled ? 'unavailable' : 'complete', JSON.stringify(outcome));
  if (cancelled) {
    assert.equal(outcome.reason, 'cancelled');
    assert.deepEqual(readdirSync(diagnostics), []);
  }
  assert.equal(await check(), '0', 'worker snapshot left V8 object-move tracking active');
  console.log(JSON.stringify({ node: process.version, cancelled, status: outcome.status }));
} finally {
  await worker.terminate();
}
`;
      const result = await runSnapshotScript(source, ownerUrl, signal, resolveTestNodeExecPath());
      expect(result.error).toBeUndefined();
      expect(result.status, [result.stderr, result.stdout].join("\n")).toBe(0);
    },
  );

  it.for([
    { name: "current runtime without a listener", tracking: false },
    { name: "Node with V8 object IDs released", tracking: true },
  ])("captures a native snapshot: $name", { timeout: 30_000 }, async ({ tracking }, { signal }) => {
    vi.restoreAllMocks();
    const ownerUrl = resolveRuntimeWorkerUrl(diagnosticProfileEntrypoints.snapshot);
    let sealedPath: string | undefined;
    if (!tracking) {
      sealedPath = openOpenClawStateDatabase().path + ".seal";
      await closeOpenClawStateDatabaseAsync();
    }
    const cpuOwnerUrl = resolveRuntimeWorkerUrl(diagnosticProfileEntrypoints.cpu);
    const source = `
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { Session, url } from 'node:inspector/promises';
import path from 'node:path';
import { captureDiagnosticHeapSnapshot } from ${JSON.stringify(ownerUrl.href)};
const tracking = ${JSON.stringify(tracking)};
const sealedPath = ${JSON.stringify(sealedPath)};
let sealBefore;
if (!tracking) {
  sealBefore = await readFile(sealedPath, 'utf8');
  const { captureDiagnosticCpuProfile } = await import(${JSON.stringify(cpuOwnerUrl.href)});
  const cpu = await captureDiagnosticCpuProfile({ windows: 1, windowMs: 100, signal: new AbortController().signal, hasAuthority: () => true });
  assert.equal(cpu.status, 'complete', JSON.stringify(cpu));
  assert.equal(await readFile(sealedPath, 'utf8'), sealBefore);
}
if (tracking) assert.equal(process.versions.bun, undefined, 'V8 tracking regression requires real Node');
else assert.equal(process.versions.bun ?? null, ${JSON.stringify(process.versions.bun ?? null)});
assert.equal(url(), undefined);
globalThis.snapshotMarker = { label: 'synthetic retention marker' };
const observer = tracking ? new Session() : undefined;
observer?.connect();
try {
  const tracked = await observer?.post('Runtime.evaluate', { expression: 'globalThis.snapshotMarker' });
  const outcome = await captureDiagnosticHeapSnapshot({ signal: new AbortController().signal, hasAuthority: () => true });
  assert.equal(outcome.status, 'complete', JSON.stringify(outcome));
  if (sealedPath) assert.equal(await readFile(sealedPath, 'utf8'), sealBefore);
  const result = outcome.result;
  const metadata = await stat(result.path);
  assert.ok(result.sizeBytes > 0);
  assert.equal(result.sizeBytes, metadata.size);
  // Windows stat mode bits do not encode owner-only ACL permissions.
  if (tracking || process.platform !== 'win32') assert.equal(metadata.mode & 0o777, 0o600);
  assert.equal(path.dirname(result.path), path.join(process.env.OPENCLAW_STATE_DIR, 'diagnostics'));
  for (const value of [result.heapUsedBefore, result.heapUsedAfter, result.elapsedMs]) {
    assert.ok(Number.isFinite(value) && value >= 0);
  }
  const snapshot = JSON.parse(await readFile(result.path, 'utf8'));
  assert.ok(snapshot.snapshot.node_count > 0);
  assert.ok(snapshot.strings.includes(globalThis.snapshotMarker.label));
  if (observer) {
    // Keep the observer connected: disconnecting it would hide leaked V8 tracking.
    const { heapSnapshotObjectId } = await observer.post('HeapProfiler.getHeapObjectId', { objectId: tracked.result.objectId });
    assert.equal(heapSnapshotObjectId, '0', 'snapshot left V8 object-move tracking active');
  }
  assert.equal(url(), undefined);
  console.log(JSON.stringify({ node: process.version, bun: process.versions.bun ?? null, sizeBytes: result.sizeBytes, listener: false }));
} finally {
  observer?.disconnect();
}
`;
    const result = await runSnapshotScript(
      source,
      ownerUrl,
      signal,
      tracking ? resolveTestNodeExecPath() : process.execPath,
    );
    expect(result.error).toBeUndefined();
    expect(result.status, [result.stderr, result.stdout].join("\n")).toBe(0);
    if (!tracking) {
      console.log("HEAP_SNAPSHOT_NATIVE", result.stdout.trim());
      await using reader = createAgentSchemaInspectionWorker();
      const inspection = await reader.inspectState(
        {
          pathname: path.join(stateDir, "state", "openclaw.sqlite"),
          supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
          requireStartupMigrationReadiness: true,
          purpose: "runtime",
          scope: "state",
        },
        undefined,
      );
      expect(inspection?.startupMetrics).toMatchObject({
        stateIntegrityCheckCount: 0,
        stateSealCount: 1,
      });
    }
  });
});
