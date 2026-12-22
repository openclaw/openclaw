import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { loadavg } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/schema/sessions-list.ts";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.ts";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import { stopChild } from "../lib/gateway-bench-child.ts";
import {
  controlGatewayProfile,
  measureGatewayCpuUsage,
  readGatewayCpuProfile,
  readGatewayCpuUsage,
  readGatewayHeapProfile,
} from "../lib/gateway-bench-profile.ts";
import {
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  gatewayBenchCpuProfileArgs,
  waitForInitialProbe,
} from "../lib/gateway-bench-runtime.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";
import { stressAnswerMessages } from "./team-shape-restart-report.ts";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "40967" },
    samples: { type: "string", default: "5" },
    limit: { type: "string" },
    clients: { type: "string" },
    "cold-burst": { type: "boolean", default: false },
    "archive-title-burst": { type: "boolean", default: false },
    "first-chat": { type: "boolean", default: false },
    "cpu-prof": { type: "boolean", default: false },
    "search-allocation": { type: "boolean", default: false },
    "poll-ms": { type: "string", default: "5000" },
    "state-dir": { type: "string" },
    entry: { type: "string", default: "dist/entry.js" },
    revision: { type: "string" },
    "start-at": { type: "string" },
    "mutation-ms": { type: "string", default: "0" },
    variants: { type: "string" },
  },
});
const integer = (raw: string, label: string, min = 1) =>
  parseStrictIntegerOption({ raw, label, min, fallback: min });
const port = integer(values.port, "--port", 40000);
if (port > 65535) {
  throw new Error("--port must be between 40000 and 65535");
}
const samples = integer(values.samples, "--samples");
const archiveTitleBurst = values["archive-title-burst"];
const limit = integer(values.limit ?? (archiveTitleBurst ? "3" : "100"), "--limit");
const firstChat = values["first-chat"];
if (firstChat && archiveTitleBurst) {
  throw new Error("--first-chat and --archive-title-burst require separate runs");
}
const coldBurst = values["cold-burst"] || archiveTitleBurst || firstChat;
if (values["cpu-prof"] && !coldBurst) {
  throw new Error("--cpu-prof requires --cold-burst, --archive-title-burst, or --first-chat");
}
const searchAllocation = values["search-allocation"];
if (values.variants && (coldBurst || searchAllocation)) {
  throw new Error("--variants selects list variants and cannot run with burst or allocation modes");
}
const clientCount = integer(values.clients ?? (coldBurst ? "65" : "35"), "--clients");
const pollMs = integer(values["poll-ms"], "--poll-ms", 0);
const mutationMs = integer(values["mutation-ms"], "--mutation-ms", 0);
if (
  coldBurst &&
  (path.basename(values.entry) !== "entry.js" ||
    path.basename(path.dirname(path.resolve(values.entry))) !== "dist" ||
    values["start-at"] ||
    searchAllocation ||
    mutationMs)
) {
  throw new Error("--cold-burst requires a built dist/entry.js and no other workload options");
}
if (!values["state-dir"]) {
  throw new Error("--state-dir is required (offline team-shape fixture)");
}
const root = path.resolve(values["state-dir"]);
const output = path.join(root, `list-measure-${Date.now()}`);
const clients: ReturnType<typeof createGatewayWsClient>[] = [];
const parentKey = "agent:main:dashboard:team-shape-list-parent";
let gateway: ChildProcess | undefined;
let closeProvider: (() => Promise<void>) | undefined;
let closing = false;
let clientFailure: Error | undefined;
const summarize = (numbers: number[]) => {
  const sorted = numbers.toSorted((a, b) => a - b);
  const percentile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return {
    count: numbers.length,
    mean: numbers.reduce((a, b) => a + b, 0) / numbers.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: sorted.at(-1),
  };
};
async function rpc(client: (typeof clients)[number], method: string, params: unknown) {
  const response = await client.request(method, params, 60_000);
  if (!response.ok) {
    throw new Error(`${method}: ${JSON.stringify(response.error)}`);
  }
  return response.payload;
}
async function connect() {
  const client = createGatewayWsClient({ url: `ws://127.0.0.1:${port}` });
  clients.push(client);
  client.ws.on("error", (error) => {
    clientFailure ??= error;
  });
  client.ws.on("close", (code) => {
    if (!closing) {
      clientFailure ??= new Error(`client closed unexpectedly (${code})`);
    }
  });
  await client.waitOpen();
  await rpc(client, "connect", {
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: {
      id: "gateway-client",
      displayName: "synthetic-list-measurement",
      version: "1.0.0",
      platform: process.platform,
      mode: "backend",
    },
    role: "operator",
    scopes: ["operator.read", "operator.admin", ...(firstChat ? ["operator.write"] : [])],
    caps: [],
  });
  return client;
}
async function connectCohort() {
  for (let offset = 0; offset < clientCount; offset += 30) {
    await Promise.all(Array.from({ length: Math.min(30, clientCount - offset) }, connect));
  }
}
async function closeClients() {
  closing = true;
  await Promise.all(
    clients.splice(0).map(
      (client) =>
        new Promise<void>((resolve) => {
          if (client.ws.readyState === client.ws.CLOSED) {
            resolve();
            return;
          }
          client.ws.once("close", resolve);
          client.close();
        }),
    ),
  );
  closing = false;
}
let cleanupPromise: Promise<void> | undefined;
function cleanup() {
  return (cleanupPromise ??= (async () => {
    try {
      await closeClients();
      if (gateway) {
        const result = await stopChild(gateway, { teardownGraceMs: 10_000 });
        if (result.exitCode === null && result.signal === null) {
          throw new Error("Gateway cleanup failed");
        }
      }
    } finally {
      await closeProvider?.();
    }
  })());
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  });
}
async function measureFirstChat(keys: string[], started: number) {
  const sessionKey = keys.find((key) => key.startsWith("agent:main:dashboard:"));
  if (!sessionKey) {
    throw new Error("First chat requires a visible dashboard session in the team-stress fixture");
  }
  const client = clients[0]!;
  const elapsed = () => performance.now() - started;
  const openingMs = elapsed();
  const opened = await rpc(client, "chat.history", { sessionKey, limit: 20 });
  if (
    !isRecord(opened) ||
    !Array.isArray(opened.messages) ||
    !isRecord(opened.sessionInfo) ||
    opened.sessionInfo.key !== sessionKey ||
    !opened.sessionId
  ) {
    throw new Error("Could not open the selected session");
  }
  const openedMs = elapsed();
  const id = randomUUID();
  const ack = await rpc(client, "chat.send", {
    sessionKey,
    message: `INPUT_${id}`,
    idempotencyKey: id,
  });
  const acknowledgedMs = elapsed();
  if (!isRecord(ack) || typeof ack.runId !== "string") {
    throw new Error("Expected a chat.send run ID");
  }
  let durableMs: number | undefined;
  let historyRetries = 0;
  while (elapsed() - acknowledgedMs < 60_000) {
    const response = await client.request(
      "chat.history",
      {
        sessionKey,
        limit: 20,
        inputRunIds: [ack.runId],
      },
      60_000,
    );
    if (!response.ok) {
      const error = response.error;
      if (
        isRecord(error) &&
        error.code === "UNAVAILABLE" &&
        error.retryable === true &&
        typeof error.retryAfterMs === "number" &&
        error.retryAfterMs > 0 &&
        elapsed() - acknowledgedMs + error.retryAfterMs < 60_000
      ) {
        historyRetries++;
        await delay(error.retryAfterMs);
        continue;
      }
      throw new Error(`chat.history: ${JSON.stringify(error)}`);
    }
    const page = response.payload;
    if (
      !isRecord(page) ||
      page.sessionId !== opened.sessionId ||
      !Array.isArray(page.inputReceipts)
    ) {
      throw new Error("Session changed or input receipts missing during first chat");
    }
    const receipt: unknown = page.inputReceipts.find(
      (item: unknown) => isRecord(item) && item.runId === ack.runId,
    );
    if (
      isRecord(receipt) &&
      !receipt.cancelled &&
      (receipt.state === "pending" || receipt.state === "consumed")
    ) {
      durableMs ??= elapsed();
      if (
        receipt.state === "consumed" &&
        isRecord(page.pendingInputs) &&
        page.pendingInputs.total === 0 &&
        isRecord(page.sessionInfo) &&
        page.sessionInfo.hasActiveRun === false &&
        stressAnswerMessages(page, id).length === 1
      ) {
        return {
          openingMs,
          openedMs,
          acknowledgedMs,
          durableMs,
          settledMs: elapsed(),
          historyRetries,
        };
      }
    }
    await delay(25);
  }
  throw new Error("First chat did not settle with a consumed input and one persisted reply");
}
async function measure() {
  let fixture: unknown;
  let startedAt: number;
  let processStarted: number;
  let readyMs: number;
  const hostLoadBefore = loadavg();
  {
    fixture = JSON.parse(readFileSync(path.join(root, "team-shape-summary.json"), "utf8"));
    if (!isRecord(fixture) || fixture.format !== "openclaw-team-shape-v1") {
      throw new Error(
        "--state-dir must contain a generated team-shape fixture; never use live state",
      );
    }
    mkdirSync(output);
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", resolve);
    });
    await new Promise<void>((resolve, reject) => {
      probe.close((error) => (error ? reject(error) : resolve()));
    });
    const log = createWriteStream(path.join(output, "gateway.log"));
    const config = JSON.parse(readFileSync(path.join(root, "openclaw.json"), "utf8"));
    config.diagnostics = { ...config.diagnostics, enabled: true };
    if (firstChat) {
      const { startRestartStressProvider } = await import("./team-shape-restart-provider.ts");
      const model = "stress-mock";
      const provider = await startRestartStressProvider({
        dry: true,
        model,
        onActivity() {},
        onSustainedRateLimit() {},
      });
      closeProvider = () => provider.close();
      const ref = "openai/" + model;
      const agentRuntime = { id: "openclaw" };
      config.plugins = { enabled: true, allow: ["openai"] };
      config.models = {
        mode: "replace",
        catalogRefresh: { enabled: false },
        providers: {
          openai: {
            api: "openai-responses",
            baseUrl: provider.baseUrl,
            agentRuntime,
            apiKey: "synthetic-first-chat",
            request: { allowPrivateNetwork: true },
            models: [
              {
                id: model,
                name: "Synthetic first chat",
                agentRuntime,
                input: ["text"],
                reasoning: false,
                contextWindow: 128_000,
                maxTokens: 4096,
              },
            ],
          },
        },
      };
      Object.assign(config.agents.defaults, {
        model: { primary: ref },
        utilityModel: ref,
        modelPolicy: { allow: [ref] },
        models: { [ref]: { agentRuntime, params: { transport: "sse", openaiWsWarmup: false } } },
        skipBootstrap: true,
        skills: [],
        thinkingDefault: "off",
      });
    }
    if (searchAllocation) {
      config.models = { ...config.models, catalogRefresh: { enabled: false } };
    }
    const configPath = path.join(output, "openclaw.json");
    writeFileSync(configPath, JSON.stringify(config));
    const preload = path.join(output, "rpc-preload.mjs");
    writeFileSync(
      preload,
      coldBurst
        ? `import { isMainThread } from 'node:worker_threads';
import { channel } from 'node:diagnostics_channel';
if (isMainThread) {
  let rows = [];
  const seen = new Set();
  const sample = channel('openclaw.session.projection.sample');
  const work = { reads: 0, repeatedReads: 0, ownershipReads: 0 };
  let projection;
  channel('openclaw.session.projection').subscribe(event => {
    if (event.reads) {
      for (const generation of event.reads) {
        work.reads++;
        if (seen.has(generation)) work.repeatedReads++;
        seen.add(generation);
      }
    } else if (event.ownershipReads !== undefined) {
      work.ownershipReads += event.ownershipReads;
    } else if (typeof event.pending === 'boolean') {
      projection = event;
    } else {
      Object.assign(work, event);
    }
  });
  channel('openclaw.session.list').subscribe(event => {
    if (event.operation !== 'sessions.list' || rows.length >= ${clientCount * 2}) return;
    const row = { phaseDurationsMs: event.phaseDurationsMs };
    for (const key of ['handlerElapsedMs', 'prepareThreadCpuMs', 'rowThreadCpuMs',
      'responseThreadCpuMs', 'prepareSyncMs', 'rowSyncMs', 'yieldWaitMs', 'yieldCount',
      'selectedRowCount', 'dirtyRowCount', 'materializedRowCount', 'reusedRowCount']) {
      if (typeof event[key] === 'number') row[key] = event[key];
    }
    rows.push(row);
  });
  process.on('message', message => {
    if (message?.channel !== 'cold-list-capture') return;
    process.channel?.ref();
    projection = undefined;
    sample.publish(undefined);
    const snapshot = projection ? { ...work, ...projection } : { pending: null, dirty: null };
    process.send({ channel: 'cold-list-capture', rows, work: snapshot, cpu: process.cpuUsage(), rss: process.memoryUsage.rss() }, () => process.channel?.unref());
    rows = [];
  });
  process.channel?.unref();
}`
        : `import { isMainThread } from 'node:worker_threads';
import { channel } from 'node:diagnostics_channel';
const sessionLists = channel('openclaw.session.list');
if (isMainThread) {
  const { onTrustedInternalDiagnosticEvent, setDiagnosticsEnabledForProcess, waitForDiagnosticEventsDrained } =
    await import(${JSON.stringify(new URL("../../src/infra/diagnostic-events.ts", import.meta.url).href)});
  setDiagnosticsEnabledForProcess(true);
  let rows;
  let rowWork;
  sessionLists.subscribe(event => {
    if (rowWork && event.operation === 'sessions.list') rowWork.push({ selected: event.selectedRowCount, dirty: event.dirtyRowCount,
      materialized: event.materializedRowCount, reused: event.reusedRowCount });
  });
  onTrustedInternalDiagnosticEvent(event => {
    if (rows && event.type === 'gateway.rpc' && event.method === 'sessions.list') {
      if (rows.length >= 100000) throw new Error('RPC capture exceeded its bound');
      rows.push({ phase: event.phase, durationMs: event.durationMs,
        admissionMs: event.admissionMs, queueWaitMs: event.queueWaitMs });
    }
  }, { includeTrusted: ['gateway.rpc'] });
  process.on('message', async message => {
    if (message?.channel !== 'openclaw-gateway-bench-profile' || message.kind !== 'cpu') return;
    if (message.action === 'start') { rows = []; rowWork = []; }
    if (message.action === 'stop') {
      process.channel?.ref();
      await waitForDiagnosticEventsDrained();
      process.send({ channel: 'list-rpc-capture', rows, rowWork }, () => process.channel?.unref());
      rows = undefined;
      rowWork = undefined;
    }
  });
  process.channel?.unref();
}`,
    );
    const profile = `team-shape-${port}`;
    startedAt = Date.now();
    processStarted = performance.now();
    gateway = spawn(
      process.execPath,
      buildGatewayBenchChildArgs(
        values.entry,
        port,
        coldBurst
          ? [
              ...gatewayBenchCpuProfileArgs(values["cpu-prof"] ? output : undefined),
              "--import",
              preload,
            ]
          : [
              "--import",
              "./scripts/tsx.mjs",
              "--import",
              preload,
              "--import",
              "./scripts/lib/gateway-bench-profile-preload.ts",
            ],
      ),
      {
        detached: true,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: createGatewayBenchEnv(path.join(root, "home"), configPath, {
          startupTrace: coldBurst,
          caseEnv: {
            OPENCLAW_STATE_DIR: root,
            OPENCLAW_PROFILE: profile,
            TMPDIR: path.join(root, "tmp"),
            OPENCLAW_SKIP_CHANNELS: "1",
            OPENCLAW_SYSTEMD_UNIT: `openclaw-gateway-${profile}`,
            OPENCLAW_LAUNCHD_LABEL: `ai.openclaw.${profile}`,
          },
        }),
      },
    );
    gateway.stdout?.pipe(log);
    gateway.stderr?.pipe(log);
    const child = gateway;
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    const readiness = await waitForInitialProbe({
      port,
      path: "/readyz",
      startAt: processStarted,
      deadlineAt: processStarted + 180_000,
      isDone: exited,
    });
    if (exited()) {
      throw new Error(`Gateway exited: ${output}`);
    }
    if (readiness.ms === null) {
      throw new Error(
        `Gateway readiness timed out: ${output} ${JSON.stringify(readiness.transitions)}`,
      );
    }
    readyMs = readiness.ms;
    if (!coldBurst) {
      await readGatewayCpuUsage(gateway);
      await delay(10_000);
    }
  }
  if (searchAllocation) {
    const client = await connect();
    const queries = [
      "inv",
      "inve",
      "invest",
      "agent:",
      "assistant",
      "openclaw",
      "unmatched search",
    ];
    const round = async (
      timings: number[],
      digest: ReturnType<typeof createHash>,
      rawReplies?: string[],
    ) => {
      for (const search of queries) {
        const at = performance.now();
        const result = await rpc(client, "sessions.list", {
          search,
          limit,
          source: "sessions-page",
        });
        timings.push(performance.now() - at);
        if (
          !isRecord(result) ||
          !Array.isArray(result.sessions) ||
          typeof result.totalCount !== "number"
        ) {
          throw new Error("Expected full sessions.list results");
        }
        rawReplies?.push(JSON.stringify(result));
        const { ts: _ts, ...page } = result;
        page.sessions = result.sessions.map((row: unknown) => {
          if (!isRecord(row)) {
            throw new Error("Expected a sessions.list row");
          }
          const { snapshotAt: _snapshotAt, ...fields } = row;
          return fields;
        });
        digest.update(JSON.stringify(page)).update("\n");
      }
    };
    const warmReplies: string[] = [];
    await round([], createHash("sha256"), warmReplies);
    writeFileSync(path.join(output, "warm-replies.jsonl"), warmReplies.join("\n") + "\n");
    const hostLoadAtSampling = loadavg();
    const results = [];
    for (let sample = 0; sample < samples; sample++) {
      const timings: number[] = [];
      const digest = createHash("sha256");
      const profilePath = path.join(output, `search-${sample + 1}.heapprofile`);
      const options = { includeCollectedObjects: true };
      await controlGatewayProfile(gateway, "heap", "start", profilePath, options);
      try {
        for (let repeat = 0; repeat < 12; repeat++) {
          await round(timings, digest);
        }
      } finally {
        await controlGatewayProfile(gateway, "heap", "stop", profilePath, options);
      }
      const profile = readGatewayHeapProfile(profilePath, options);
      results.push({
        profilePath,
        sampledBytesPerCall: profile.sampledAllocatedBytes / timings.length,
        latencyMs: summarize(timings),
        responseDigest: digest.digest("hex"),
      });
    }
    const report = {
      revision: values.revision,
      fixture,
      queries,
      limit,
      readyMs,
      hostLoadBefore,
      hostLoadAtSampling,
      hostLoadAfter: loadavg(),
      results,
    };
    writeFileSync(path.join(output, "result.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ output, results }));
    return;
  }
  if (coldBurst) {
    const request: SessionsListParams = archiveTitleBurst
      ? {
          source: "command-palette",
          rowMode: "compact",
          search: "investigation",
          searchTitlesOnly: true,
          archived: true,
          limit,
        }
      : { source: "sidebar", rowMode: "sidebar", limit, archived: false };
    await connectCohort();
    const connectedMs = performance.now() - processStarted;
    const child = gateway;
    const capture = (expected: number) =>
      new Promise<{ handlers: unknown[]; work: Record<string, unknown> }>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.off("message", listener);
          reject(new Error("Cold burst handler capture timed out"));
        }, 30_000);
        const listener = (message: unknown) => {
          if (!isRecord(message) || message.channel !== "cold-list-capture") {
            return;
          }
          clearTimeout(timer);
          child.off("message", listener);
          if (
            !Array.isArray(message.rows) ||
            message.rows.length !== expected ||
            !isRecord(message.work)
          ) {
            reject(new Error("Incomplete cold burst handler capture"));
            return;
          }
          resolve({
            handlers: message.rows,
            work: { ...message.work, cpu: message.cpu, rss: message.rss },
          });
        };
        child.on("message", listener);
        child.send({ channel: "cold-list-capture" });
      });
    const results = [];
    const selections: Array<{ keys: string[]; totalCount: number }> = [];
    for (const phase of firstChat ? ["cold"] : ["cold", "warm"]) {
      const replies: Record<string, unknown>[] | undefined = archiveTitleBurst ? [] : undefined;
      const cohort = await Promise.all(
        clients.map(async (client, index) => {
          const at = performance.now();
          const result = await rpc(client, "sessions.list", request);
          const finishedMs = performance.now() - processStarted;
          const latencyMs = performance.now() - at;
          if (
            !isRecord(result) ||
            !Array.isArray(result.sessions) ||
            !result.sessions.length ||
            result.count !== result.sessions.length ||
            typeof result.totalCount !== "number" ||
            result.totalCount < result.sessions.length
          ) {
            throw new Error("Cold burst requires a nonempty full sessions.list result");
          }
          const keys = result.sessions.map((row: unknown) => {
            if (!isRecord(row) || typeof row.key !== "string") {
              throw new Error("sessions.list returned a row without its stable key");
            }
            return row.key;
          });
          selections.push({ keys, totalCount: result.totalCount });
          if (replies) {
            replies[index] = result;
          }
          return { latencyMs, finishedMs, count: keys.length, totalCount: result.totalCount };
        }),
      );
      if (clientFailure) {
        throw clientFailure;
      }
      const { handlers, work } = await capture(clientCount);
      results.push({
        phase,
        responseDigest:
          replies &&
          createHash("sha256")
            .update(
              JSON.stringify(
                replies.map(({ ts: _ts, path: _path, ...page }) => page),
                (key, value) => (key === "snapshotAt" ? undefined : value),
              ),
            )
            .digest("hex"),
        latencyMs: summarize(cohort.map((sample) => sample.latencyMs)),
        firstResultFromStartMs: Math.min(...cohort.map((sample) => sample.finishedMs)),
        samples: cohort,
        handlers,
        work,
      });
    }
    const selection = selections[0];
    const expectedSelection = JSON.stringify(selection);
    const equalSelection = selections.every((item) => JSON.stringify(item) === expectedSelection);
    if (!selection || (firstChat && !equalSelection)) {
      throw new Error("Cold burst returned inconsistent session selections");
    }
    const chat = firstChat ? await measureFirstChat(selection.keys, processStarted) : undefined;
    if (clientFailure) {
      throw clientFailure;
    }
    let settlement;
    if (chat) {
      const deadline = performance.now() + 30_000;
      for (;;) {
        const { work } = await capture(0);
        if (work.pending === null && results[0]?.work.pending === null) {
          settlement = { work, fromStartMs: null };
          break;
        }
        if (work.pending === false && work.dirty === 0) {
          settlement = { work, fromStartMs: performance.now() - processStarted };
          break;
        }
        if (performance.now() >= deadline || typeof work.pending !== "boolean") {
          throw new Error("Missing or unsettled session projection");
        }
        await delay(25);
      }
    }
    const report = {
      settlement,
      mode: firstChat ? "first-chat" : archiveTitleBurst ? "archive-title-burst" : "cold-burst",
      request,
      chat,
      revision: values.revision,
      entry: path.resolve(values.entry),
      fixture,
      port,
      clientCount,
      limit,
      startedAt,
      readyMs,
      connectedMs,
      reconnectMs: connectedMs - readyMs,
      hostLoadBefore,
      hostLoadAfter: loadavg(),
      selection,
      equalSelection,
      results,
    };
    writeFileSync(path.join(output, "result.json"), JSON.stringify(report, null, 2));
    if (!equalSelection) {
      throw new Error(`Cold/warm session selections differ: ${output}`);
    }
    console.log(
      JSON.stringify({
        output,
        completed: true,
        chat,
        settlement,
        readyMs,
        connectedMs,
        equalSelection,
        results: results.map((result) => ({
          phase: result.phase,
          latencyMs: result.latencyMs,
          firstResultFromStartMs: result.firstResultFromStartMs,
        })),
      }),
    );
    return;
  }
  const allVariants: Array<{ name: string; params: SessionsListParams; stateless?: boolean }> = [
    { name: "sidebar", params: { rowMode: "sidebar", source: "sidebar" } },
    {
      name: "sidebar-agent",
      params: {
        rowMode: "sidebar",
        source: "sidebar",
        archived: false,
        includeGlobal: true,
        includeUnknown: true,
        configuredAgentsOnly: true,
        agentId: "main",
      },
    },
    { name: "general", params: { source: "sessions-page" } },
    {
      name: "active-search",
      // Mirrors the agent sessions_list tool: one cursorless full read per call.
      stateless: true,
      params: {
        activeOnly: true,
        archived: "all",
        includeGlobal: true,
        includeUnknown: true,
        excludeSubagents: true,
        ownerId: "team-shape-profile-0",
        search: "team-shape",
        limit: 100,
      },
    },
    {
      name: "runtime-search",
      params: { source: "sessions-page", search: "openclaw", archived: "all" },
    },
    { name: "compact", params: { rowMode: "compact", source: "agent-roster" } },
    {
      name: "involving",
      params: {
        rowMode: "sidebar",
        source: "sidebar",
        involvingProfileId: "team-shape-profile-0",
      },
    },
    {
      name: "owner-counts",
      params: {
        source: "sidebar",
        includeOwnerSessionCounts: true,
        limit: 1,
        archived: false,
        includeDerivedTitles: false,
        includeLastMessage: false,
        includeGlobal: false,
        includeUnknown: false,
        excludeSubagents: true,
        excludeCron: true,
        excludeSystem: true,
        excludeDock: true,
      },
    },
    {
      name: "children",
      params: {
        rowMode: "compact",
        source: "chat-pane",
        spawnedBy: parentKey,
      },
    },
  ];
  const selectedVariants = values.variants?.split(",").map((name) => name.trim());
  const linkedSidebar = selectedVariants?.includes("linked-sidebar");
  if (linkedSidebar && selectedVariants?.length !== 1) {
    throw new Error("Run linked-sidebar alone because it pins a parent in the fixture");
  }
  const variants = selectedVariants
    ? selectedVariants.map((name) => {
        const source = linkedSidebar ? "sidebar-agent" : name;
        const variant = allVariants.find((candidate) => candidate.name === source);
        if (!variant) {
          throw new Error(`--variants: unknown variant ${name}`);
        }
        return linkedSidebar ? { name, params: variant.params, stateless: true } : variant;
      })
    : allVariants;
  const childKeys = Array.from(
    { length: 4 },
    (_, index) => `agent:main:dashboard:team-shape-list-child-${index}`,
  );
  for (let index = 0; index < clientCount; index++) {
    const client = await connect();
    if (index === 0) {
      await rpc(client, "sessions.create", { key: parentKey, visibility: "shared" });
      for (const key of childKeys) {
        await rpc(client, "sessions.create", {
          key,
          parentSessionKey: parentKey,
          spawnDepth: 1,
          fork: false,
          visibility: "shared",
        });
      }
      if (linkedSidebar) {
        await rpc(client, "sessions.patch", { key: parentKey, pinned: true });
      }
    }
  }
  await closeClients();
  console.log(JSON.stringify({ ready: true, output }));
  if (values["start-at"]) {
    const startAt = integer(values["start-at"], "--start-at");
    if (Date.now() >= startAt) {
      throw new Error("--start-at passed before fixture readiness");
    }
    await delay(startAt - Date.now());
  }
  const connectStart = performance.now();
  await connectCohort();
  const reconnectMs = performance.now() - connectStart;
  const child = gateway;
  const results = [];
  const revisionsByVariant = new Map(
    variants.map((variant) => [variant.name, new Map<(typeof clients)[number], string>()]),
  );
  for (const phase of ["reconnect", "steady"] as const) {
    for (const variant of variants) {
      const revisions = revisionsByVariant.get(variant.name)!;
      const count = phase === "reconnect" ? 1 : samples;
      const timings: number[] = [];
      const responseBytes: number[] = [];
      const shapes = { full: 0, unchanged: 0, delta: 0 };
      const returnedCounts = new Set<number>();
      const totalCounts = new Set<number>();
      const profilePath = path.join(output, `${variant.name}-${phase}.cpuprofile`);
      await controlGatewayProfile(child, "cpu", "start", profilePath);
      const before = await readGatewayCpuUsage(child);
      let mutations = 0;
      const mutationTarget =
        mutationMs && phase === "steady"
          ? Math.max(0, Math.ceil(((count - 1) * pollMs) / mutationMs) - 1)
          : 0;
      let mutationFailure: unknown;
      let mutation: Promise<void> = Promise.resolve();
      let mutationBusy = false;
      const timer =
        mutationTarget > 0
          ? setInterval(() => {
              if (mutationBusy || mutationFailure || mutations >= mutationTarget) {
                return;
              }
              mutationBusy = true;
              mutation = rpc(clients[0]!, "sessions.patch", {
                key: `agent:main:team-shape-session-${1 + (mutations % 999)}`,
                label: `Synthetic ${variant.name} mutation ${mutations}`,
              })
                .then(
                  () => {
                    mutations++;
                  },
                  (error: unknown) => {
                    mutationFailure = error;
                  },
                )
                .finally(() => {
                  mutationBusy = false;
                });
            }, mutationMs)
          : undefined;
      try {
        for (let index = 0; index < count; index++) {
          const started = performance.now();
          await Promise.all(
            clients.map(async (client) => {
              const at = performance.now();
              const result = await rpc(client, "sessions.list", {
                limit,
                archived: "all",
                ...variant.params,
                ...(variant.stateless
                  ? {}
                  : {
                      ifRowsRevision: revisions.has(client) ? `delta:${revisions.get(client)}` : "",
                    }),
              });
              if (
                !isRecord(result) ||
                typeof result.count !== "number" ||
                typeof result.totalCount !== "number"
              ) {
                throw new Error("sessions.list returned no session counts");
              }
              if (
                variant.name === "runtime-search"
                  ? result.count !== 0 || result.totalCount !== 0
                  : variant.name !== "active-search" &&
                    (result.count === 0 || result.totalCount === 0)
              ) {
                throw new Error(`${variant.name}: unexpected fixture result counts`);
              }
              if (
                linkedSidebar &&
                (!Array.isArray(result.sessions) ||
                  !result.sessions.some(
                    (row: unknown) =>
                      isRecord(row) &&
                      row.key === parentKey &&
                      isDeepStrictEqual(row.childSessions, childKeys),
                  ))
              ) {
                throw new Error("Expected the sidebar parent and its four linked children");
              }
              if (
                variant.name === "owner-counts" &&
                (!Array.isArray(result.ownerSessionCounts) ||
                  result.ownerSessionCounts.length === 0)
              ) {
                throw new Error("Owner variant returned no owner counts");
              }
              timings.push(performance.now() - at);
              responseBytes.push(Buffer.byteLength(JSON.stringify(result)));
              returnedCounts.add(result.count);
              totalCounts.add(result.totalCount);
              shapes[result.rowsUnchanged ? "unchanged" : result.rowsDelta ? "delta" : "full"]++;
              if (typeof result.rowsRevision === "string") {
                revisions.set(client, result.rowsRevision);
              }
            }),
          );
          if (clientFailure) {
            throw clientFailure;
          }
          if (index + 1 < count) {
            await delay(Math.max(0, pollMs - (performance.now() - started)));
          }
        }
        const mutationDeadline = performance.now() + 5_000;
        while (performance.now() < mutationDeadline) {
          if (mutations >= mutationTarget || mutationFailure) {
            break;
          }
          await delay(20);
        }
      } finally {
        clearInterval(timer);
        await mutation;
      }
      if (mutationFailure) {
        throw mutationFailure instanceof Error
          ? mutationFailure
          : new Error("Synthetic metadata mutation failed", { cause: mutationFailure });
      }
      if (mutations !== mutationTarget) {
        throw new Error(`Incomplete mutation workload: ${mutations}/${mutationTarget}`);
      }
      const cpu = measureGatewayCpuUsage(before, await readGatewayCpuUsage(child));
      const capture = new Promise<unknown>((resolve, reject) => {
        const captureTimer = setTimeout(() => {
          child.off("message", listener);
          reject(new Error("RPC capture timed out"));
        }, 30_000);
        const listener = (message: unknown) => {
          if (isRecord(message) && message.channel === "list-rpc-capture") {
            clearTimeout(captureTimer);
            child.off("message", listener);
            resolve({ rpc: message.rows, rowWork: message.rowWork });
          }
        };
        child.on("message", listener);
      });
      await controlGatewayProfile(child, "cpu", "stop", profilePath);
      const rpcPhases = await capture;
      const profile = readGatewayCpuProfile(profilePath);
      if (
        !profile.diagnostics ||
        profile.diagnostics.collectionErrors ||
        profile.diagnostics.droppedEvents ||
        profile.diagnostics.droppedHistogramSamples ||
        !isRecord(rpcPhases) ||
        !Array.isArray(rpcPhases.rpc) ||
        !Array.isArray(rpcPhases.rowWork) ||
        rpcPhases.rowWork.length !== timings.length ||
        rpcPhases.rpc.filter((event: unknown) => isRecord(event) && event.phase === "handler")
          .length !== timings.length
      ) {
        throw new Error("Incomplete diagnostic capture");
      }
      const result = {
        variant: variant.name,
        phase,
        request: variant.params,
        latencyMs: summarize(timings),
        responseBytes: summarize(responseBytes),
        shapes,
        returnedCounts: [...returnedCounts],
        totalCounts: [...totalCounts],
        mutations,
        cpu,
        profile,
        rpcPhases,
      };
      results.push(result);
      console.log(JSON.stringify(result));
    }
  }
  const report = {
    revision: values.revision,
    fixture,
    port,
    clientCount,
    samples,
    limit,
    pollMs,
    mutationMs,
    reconnectMs,
    results,
  };
  writeFileSync(path.join(output, "result.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ output, reconnectMs, completed: true }));
}
try {
  await measure();
} finally {
  await cleanup();
}
