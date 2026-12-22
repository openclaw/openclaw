import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import net from "node:net";
import { loadavg } from "node:os";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.ts";
import { BASE_GATEWAY_BENCH_CONFIG } from "../lib/gateway-bench-runtime.ts";
import { createArgReader, createGatewayWsClient } from "../lib/gateway-ws-client.ts";

type PhaseMetrics = {
  wallMs: number;
  subscriberWindowMs: number;
  receipts: number;
  reads: number;
  attempts: number;
  processCpuMs: number;
  threadCpuMs: number;
  heapUsedBytes: number;
  rssBytes: number;
};

type CpuProfileNode = {
  id: number;
  children?: number[];
  callFrame?: { functionName?: string; url?: string };
};

type CpuProfile = {
  nodes?: CpuProfileNode[];
  samples?: number[];
};

const args = createArgReader();
const rowCount = Number(args.get("--rows") ?? "128");
const writeCount = Number(args.get("--writes") ?? "256");
const keysPerDep = Number(args.get("--keys") ?? "8");
const requestedPort = Number(args.get("--port") ?? "0");
const settleMs = Number(args.get("--settle-ms") ?? "4000");
const profileOut = args.get("--profile-out");
const enableProfile = args.has("--profile") || Boolean(profileOut);

assert(
  Number.isInteger(rowCount) && rowCount > 0,
  `--rows must be a positive integer (got ${rowCount})`,
);
assert(
  Number.isInteger(writeCount) && writeCount > 0,
  `--writes must be a positive integer (got ${writeCount})`,
);
assert(
  Number.isInteger(keysPerDep) && keysPerDep > 0,
  `--keys must be a positive integer (got ${keysPerDep})`,
);
assert(
  Number.isFinite(settleMs) && settleMs >= 0,
  `--settle-ms must be a non-negative number (got ${settleMs})`,
);
assert(
  process.env.OPENCLAW_CONFIG_PATH && process.env.OPENCLAW_HOME && process.env.OPENCLAW_STATE_DIR,
  "Set disposable OPENCLAW_HOME, OPENCLAW_STATE_DIR, and OPENCLAW_CONFIG_PATH before running",
);

async function reserveFreeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("failed to allocate loopback port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function summarizeCpuProfile(profile: CpuProfile) {
  const nodesById = new Map<number, CpuProfileNode>();
  const parentById = new Map<number, number>();
  for (const node of profile.nodes ?? []) {
    nodesById.set(node.id, node);
    for (const childId of node.children ?? []) {
      parentById.set(childId, node.id);
    }
  }
  const samples = profile.samples ?? [];
  let projectionInclusiveSamples = 0;
  let dependencyHelperInclusiveSamples = 0;
  for (const leafId of samples) {
    let inProjection = false;
    let inDependencyHelper = false;
    let cursor: number | undefined = leafId;
    while (cursor !== undefined) {
      const frame = nodesById.get(cursor)?.callFrame;
      const url = frame?.url ?? "";
      const fn = frame?.functionName ?? "";
      if (url.includes("session-row-projection-publication")) {
        inProjection = true;
      }
      if (
        fn === "pluginStateReadDependenciesAffected" ||
        fn === "dependencyMatchesReceiptFacts" ||
        fn === "getReceiptNamespaceIndex"
      ) {
        inDependencyHelper = true;
      }
      cursor = parentById.get(cursor);
    }
    if (inProjection) {
      projectionInclusiveSamples += 1;
    }
    if (inDependencyHelper) {
      dependencyHelperInclusiveSamples += 1;
    }
  }
  return {
    totalSamples: samples.length,
    projectionInclusiveSamples,
    dependencyHelperInclusiveSamples,
  };
}

const port = requestedPort > 0 ? requestedPort : await reserveFreeLoopbackPort();
const keys = Array.from({ length: rowCount }, (_, i) => `agent:main:harness:row-native:s${i}`);

writeFileSync(
  process.env.OPENCLAW_CONFIG_PATH,
  JSON.stringify({
    ...BASE_GATEWAY_BENCH_CONFIG,
    agents: {
      entries: { main: { workspace: `${process.env.OPENCLAW_HOME}/workspace` } },
      defaults: { model: { primary: "openai/gpt-5.5" } },
    },
    plugins: { enabled: false },
    cron: { enabled: false },
  }),
);

const { pluginStatePublication } =
  await import("../../src/plugin-state/plugin-state-publication.ts");

let commitStartMs = 0;
let subscriberWindowMs = 0;
let receipts = 0;
let reads = 0;
let attempts = 0;

pluginStatePublication.subscribeFacts((change) => {
  if (change.kind === "committed") {
    commitStartMs = performance.now();
  }
});

channel("openclaw.session.projection").subscribe((message: unknown) => {
  const event = message as { ownershipReads?: number } | undefined;
  attempts += event?.ownershipReads ?? 0;
});

const { startGatewayServer } = await import("../../src/gateway/server.ts");
const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });

try {
  const peer = createGatewayWsClient({ url: `ws://127.0.0.1:${port}` });
  await peer.waitOpen();

  async function rpc<T>(method: string, params: unknown): Promise<T> {
    const res = await peer.request(method, params, 60_000);
    assert(res.ok, JSON.stringify(res.error));
    return res.payload as T;
  }

  await rpc("connect", {
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: { id: "gateway-client", version: "dev", platform: process.platform, mode: "backend" },
    role: "operator",
    scopes: ["operator.admin", "operator.read", "operator.write"],
    caps: [],
  });

  const { registerAgentHarness } = await import("../../src/agents/harness/registry.ts");
  const { replaceSessionEntry } = await import("../../src/config/sessions/session-accessor.ts");
  const { createPluginStateKeyedStoreV2 } =
    await import("../../src/plugin-state/plugin-state-store.ts");

  const openStore = (namespace: string) =>
    createPluginStateKeyedStoreV2<string>(
      "row-native",
      { namespace, maxEntries: Math.max(2_000, rowCount * 4) },
      { assertCurrent() {} },
    );

  const bindingsStore = openStore("bindings");
  const leasesStore = openStore("leases");
  const syncStore = openStore("sync");
  const seenKeys: string[] = [];

  registerAgentHarness(
    {
      id: "row-native",
      label: "Synthetic",
      supports: () => ({ supported: true }),
      async runAttempt() {
        throw new Error("no model");
      },
      async resolveSessionRuntimeOwnershipAsync({ sessionKey }) {
        reads += 1;
        seenKeys.push(sessionKey);
        const lookupKeys = [
          sessionKey,
          ...Array.from({ length: keysPerDep - 1 }, (_, i) => `${sessionKey}-${i}`),
        ];
        const [first] = await bindingsStore.lookupMany(lookupKeys);
        const model = first?.ok ? first.value : undefined;
        await leasesStore.lookupMany(lookupKeys);
        return model
          ? { model: "native", auth: "native", modelRef: { model, provider: "openai" } }
          : undefined;
      },
    },
    { ownerPluginId: "row-native" },
  );

  for (const key of keys) {
    await bindingsStore.register(key, "original");
  }
  await syncStore.register("tick", "start");
  await bindingsStore.register("sibling", "start");

  await replaceSessionEntry(
    { agentId: "main", sessionKey: "agent:main:warmup" },
    { sessionId: "warmup", updatedAt: Date.now(), visibility: "shared" },
  );
  await rpc("sessions.list", { limit: rowCount + 64 });
  if (settleMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  }

  pluginStatePublication.subscribeFacts((change) => {
    if (change.kind === "committed") {
      subscriberWindowMs += performance.now() - commitStartMs;
      receipts += 1;
    }
  });

  const phases: Record<string, PhaseMetrics> = {};

  async function runPhase(id: string, fn: () => Promise<void>): Promise<void> {
    subscriberWindowMs = 0;
    receipts = 0;
    reads = 0;
    attempts = 0;
    seenKeys.length = 0;
    const processCpuBefore = process.cpuUsage();
    const threadCpuBefore = process.threadCpuUsage();
    const startMs = performance.now();
    await fn();
    const wallMs = performance.now() - startMs;
    const processCpu = process.cpuUsage(processCpuBefore);
    const threadCpu = process.threadCpuUsage(threadCpuBefore);
    const { heapUsed, rss } = process.memoryUsage();
    if (id === "cold") {
      assert.deepEqual([...seenKeys].toSorted(), [...keys].toSorted());
    } else {
      assert.equal(receipts, id === "update" || id === "delete" ? 1 : writeCount);
      assert.deepEqual(seenKeys, id === "update" || id === "delete" ? [keys[0]] : []);
    }
    assert.equal(attempts, reads);
    phases[id] = {
      wallMs: Number(wallMs.toFixed(3)),
      subscriberWindowMs: Number(subscriberWindowMs.toFixed(3)),
      receipts,
      reads,
      attempts,
      processCpuMs: Number(((processCpu.user + processCpu.system) / 1000).toFixed(3)),
      threadCpuMs: Number(((threadCpu.user + threadCpu.system) / 1000).toFixed(3)),
      heapUsedBytes: heapUsed,
      rssBytes: rss,
    };
  }

  async function listAndVerify(expectedFirstModel = "original"): Promise<void> {
    const payload = await rpc<{ sessions: Array<{ key: string; model?: string }> }>(
      "sessions.list",
      { limit: rowCount + 64 },
    );
    const byKey = new Map(payload.sessions.map((row) => [row.key, row]));
    for (const key of keys) {
      const expected = key === keys[0] ? expectedFirstModel : "original";
      assert.equal(byKey.get(key)?.model, expected, key);
    }
  }

  const profiler = enableProfile ? new Session() : null;
  if (profiler) {
    profiler.connect();
    await profiler.post("Profiler.enable");
    await profiler.post("Profiler.setSamplingInterval", { interval: 250 });
    await profiler.post("Profiler.start");
  }

  globalThis.gc?.();
  await new Promise((resolve) => setTimeout(resolve, 300));
  const loadBefore = loadavg().map((n) => Number(n.toFixed(2)));
  const startMemory = process.memoryUsage();

  await runPhase("cold", async () => {
    for (const [index, sessionKey] of keys.entries()) {
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        {
          sessionId: `s${index}`,
          updatedAt: Date.now(),
          agentHarnessId: "row-native",
          modelSelectionLocked: true,
          visibility: "shared",
        },
      );
    }
    await listAndVerify();
  });

  await runPhase("unrelated", async () => {
    for (let i = 0; i < writeCount; i += 1) {
      await syncStore.register("tick", `v${i}`);
    }
    await listAndVerify();
  });

  await runPhase("sibling", async () => {
    for (let i = 0; i < writeCount; i += 1) {
      await bindingsStore.register("sibling", `v${i}`);
    }
    await listAndVerify();
  });

  await runPhase("update", async () => {
    await bindingsStore.register(keys[0]!, "changed");
    await listAndVerify("changed");
  });

  await runPhase("delete", async () => {
    await bindingsStore.delete(keys[0]!);
    await listAndVerify("gpt-5.5");
  });

  let profileSummary: ReturnType<typeof summarizeCpuProfile> | undefined;
  if (profiler) {
    const result = (await profiler.post("Profiler.stop")) as { profile: CpuProfile };
    profiler.disconnect();
    profileSummary = summarizeCpuProfile(result.profile);
    if (profileOut) {
      writeFileSync(profileOut, JSON.stringify(result.profile));
    }
  }

  globalThis.gc?.();
  const endMemory = process.memoryUsage();
  const loadAfter = loadavg().map((n) => Number(n.toFixed(2)));
  const fullWallMs = Number(
    Object.values(phases)
      .reduce((sum, p) => sum + p.wallMs, 0)
      .toFixed(3),
  );
  const fullProcessCpuMs = Number(
    Object.values(phases)
      .reduce((sum, p) => sum + p.processCpuMs, 0)
      .toFixed(3),
  );
  const fullThreadCpuMs = Number(
    Object.values(phases)
      .reduce((sum, p) => sum + p.threadCpuMs, 0)
      .toFixed(3),
  );

  console.log(
    `RESULT ${JSON.stringify({
      node: process.version,
      config: { rowCount, writeCount, keysPerDep, settleMs },
      loadBefore,
      loadAfter,
      full: { wallMs: fullWallMs, processCpuMs: fullProcessCpuMs, threadCpuMs: fullThreadCpuMs },
      phases,
      memory: {
        startHeapUsedBytes: startMemory.heapUsed,
        endHeapUsedBytes: endMemory.heapUsed,
        endRssBytes: endMemory.rss,
      },
      ...(profileSummary ? { profileSummary } : {}),
    })}`,
  );
  peer.close();
} finally {
  await server.close();
}

process.exit(0);
