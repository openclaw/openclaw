import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { constants, monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { CodexAppServerClient as Client } from "../../extensions/codex/src/app-server/client.js";
import { BASE_GATEWAY_BENCH_CONFIG, createGatewayBenchEnv } from "../lib/gateway-bench-runtime.js";

assert.equal(process.platform, "linux");
const [statePath, snapshotPath, rounds = "12"] = process.argv.slice(2);
assert(statePath);
const root = path.resolve(statePath);
mkdirSync(root);
const scratch = path.join(root, "tmp");
mkdirSync(scratch);
const config = path.join(root, "openclaw.json");
writeFileSync(
  config,
  JSON.stringify({
    ...BASE_GATEWAY_BENCH_CONFIG,
    plugins: { enabled: false },
    cron: { enabled: false },
  }),
);
process.env = createGatewayBenchEnv(root, config, {
  startupTrace: false,
  caseEnv: { OPENCLAW_SKIP_CHANNELS: "1", TMPDIR: scratch },
});

const snapshotUrl = new URL(
  "../../extensions/codex/src/app-server/transport-process-snapshot.ts",
  import.meta.url,
);
let baselineLoads = 0;
if (snapshotPath) {
  const baseline = pathToFileURL(path.resolve(snapshotPath));
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        context.parentURL === baseline.href &&
        (specifier.startsWith("./") || specifier.startsWith("openclaw/"))
      ) {
        return nextResolve(specifier, { ...context, parentURL: snapshotUrl.href });
      }
      const resolved = nextResolve(specifier, context);
      if (resolved.url === snapshotUrl.href) {
        baselineLoads++;
        return { ...resolved, url: baseline.href };
      }
      return resolved;
    },
  });
}

const { startGatewayServer } = await import("../../src/gateway/server.js");
const { CodexAppServerClient } = await import("../../extensions/codex/src/app-server/client.js");
const { CODEX_APP_SERVER_VERSION } =
  await import("../../extensions/codex/src/app-server/version.js");
const { readCodexAppServerProcessSnapshot } =
  await import("../../extensions/codex/src/app-server/transport-process-snapshot.js");
const peer = path.join(root, "peer.cjs");
writeFileSync(
  peer,
  `const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { userAgent: ${JSON.stringify(`openclaw/${CODEX_APP_SERVER_VERSION}`)} } });
  } else if (method === "turn/start") {
    if (params.threadId.startsWith("retire")) {
      send({ method: "item/started", params: { item: { type: "commandExecution" } } });
    }
    setTimeout(() => send({ id, result: { turn: { id: params.threadId, status: "completed", items: [], error: null } } }), 1100);
  }
});
`,
);

type Reads = { censuses: number; statReads: number; externalBytes: number };
const allocating = new AsyncLocalStorage<Reads>();
const seenBuffers = new WeakSet<Buffer>();
const procFile = /^\/proc\/(?:\d+\/(?:stat|cmdline)|sys\/kernel\/random\/boot_id)$/u;
let recording: Reads | undefined;
const { open, readFile, readdir } = fs;
const allocUnsafeSlow = Buffer.allocUnsafeSlow.bind(Buffer);
Buffer.allocUnsafeSlow = (bytes) => {
  const sample = allocating.getStore();
  if (sample) {
    sample.externalBytes += bytes;
  }
  return allocUnsafeSlow(bytes);
};
fs.readFile = new Proxy(readFile, {
  apply(target, receiver, args: Parameters<typeof readFile>) {
    const sample = recording;
    if (sample && typeof args[0] === "string" && procFile.test(args[0])) {
      sample.statReads += Number(args[0].endsWith("/stat"));
      return allocating.run(sample, () => Reflect.apply(target, receiver, args));
    }
    return Reflect.apply(target, receiver, args);
  },
});
fs.open = async (file, ...args) => {
  const sample = recording;
  const handle = await open(file, ...args);
  if (sample && typeof file === "string" && procFile.test(file)) {
    sample.statReads += Number(file.endsWith("/stat"));
    handle.read = new Proxy(handle.read.bind(handle), {
      apply(target, receiver, readArgs: unknown[]) {
        const [buffer] = readArgs;
        if (Buffer.isBuffer(buffer) && !seenBuffers.has(buffer)) {
          seenBuffers.add(buffer);
          sample.externalBytes += buffer.byteLength;
        }
        return Reflect.apply(target, receiver, readArgs);
      },
    });
  }
  return handle;
};
fs.readdir = new Proxy(readdir, {
  apply(target, receiver, args: Parameters<typeof readdir>) {
    if (recording && args[0] === "/proc") {
      recording.censuses++;
    }
    return Reflect.apply(target, receiver, args);
  },
});
syncBuiltinESMExports();

async function measure<T>(run: () => Promise<T>) {
  const reads = { censuses: 0, statReads: 0, externalBytes: 0 };
  const loop = monitorEventLoopDelay({ resolution: 1 });
  const elapsed = performance.now();
  let major = 0;
  const gc = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const detail = "detail" in entry ? entry.detail : undefined;
      if (
        entry.startTime >= elapsed &&
        detail &&
        typeof detail === "object" &&
        "kind" in detail &&
        detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR
      ) {
        major++;
      }
    }
  });
  gc.observe({ entryTypes: ["gc"] });
  loop.enable();
  await setImmediate();
  recording = reads;
  const cpu = process.threadCpuUsage();
  try {
    const value = await run();
    const used = process.threadCpuUsage(cpu);
    await setImmediate();
    return {
      value,
      ...reads,
      wallMs: performance.now() - elapsed,
      mainMs: (used.user + used.system) / 1e3,
      maxStallMs: loop.max / 1e6,
      major,
    };
  } finally {
    recording = undefined;
    loop.disable();
    gc.disconnect();
  }
}

const clients = new Set<Client>();
async function start() {
  const client = await CodexAppServerClient.start({
    transport: "stdio",
    commandSource: "config",
    command: process.execPath,
    args: [peer, "app-server"],
    cwd: root,
  });
  clients.add(client);
  await client.initialize();
  return client;
}
async function close(client: Client, retired = false) {
  const result = await client.closeAndWait({ forceKillDelayMs: 500, exitTimeoutMs: 3_000 });
  assert.deepEqual(result, { exited: true, cleanup: retired ? "uncertain" : "closed" });
  clients.delete(client);
}
async function turn(client: Client, threadId: string) {
  const result = await client.request<{ turn: { id: string } }>("turn/start", {
    threadId,
    input: [],
  });
  assert.equal(result.turn.id, threadId);
}

const server = await startGatewayServer(41570, { bind: "loopback", controlUiEnabled: false });
try {
  const scan = await measure(async () => (await readCodexAppServerProcessSnapshot()).length);
  assert(
    scan.value >= 2_000,
    "benchmark requires 2,000 idle processes in an isolated PID namespace",
  );
  assert(!snapshotPath || baselineLoads > 0, "baseline was not loaded");
  const retained = await start();
  const indexes = Array.from({ length: 20 }, (_, index) => index);
  for (let round = 0; round <= Number(rounds); round++) {
    const warm = await measure(() =>
      Promise.all(indexes.map((index) => turn(retained, `warm-${round}-${index}`))),
    );
    const { value: oneShots, ...spawn } = await measure(() => Promise.all(indexes.map(start)));
    const wait = await measure(() =>
      Promise.all(oneShots.map((client, index) => turn(client, `retire-${round}-${index}`))),
    );
    const stop = await measure(() => Promise.all(oneShots.map((client) => close(client, true))));
    console.log(
      JSON.stringify({
        round,
        scan,
        warm: { ...warm, value: undefined },
        spawn,
        wait: { ...wait, value: undefined },
        stop: { ...stop, value: undefined },
        load: loadavg(),
        node: process.version,
      }),
    );
  }
  await close(retained);
} finally {
  await Promise.allSettled([...clients].map((client) => client.closeAndWait()));
  await server.close({ reason: "Codex procfs turn measurement complete" });
}
