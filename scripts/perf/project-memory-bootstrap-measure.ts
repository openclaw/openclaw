/**
 * Real Knowledge native-provider project recall with synthetic approved records.
 * node --expose-gc --import ./scripts/tsx.mjs scripts/perf/project-memory-bootstrap-measure.ts \
 *   --root .local/lane2135/native --records 6000 --projects 200 --iterations 20
 * The first invocation requires a fresh --root; it seeds and adopts a new store.
 * Add --reuse-fixture on later invocations to measure fresh owners reopening the
 * populated store without rewriting files, session rows, or initial checkpoints.
 * Repeat in fresh processes, alternating --baseline-dir <saved owner sources> and
 * current source at least five times. Modules are preloaded; cold includes provider/store startup;
 * warm holds the real registry, audience, workers and store. This is the Gateway's
 * owner path, not a chat.send/Gateway latency measurement. Allocation sampling is
 * main-thread only; process CPU includes storage/registry worker CPU.
 * Acceptance: identical prompt bytes and no material timing/CPU/allocation regression
 * for diagnostic-only changes. Keep untraced timing and --mode allocation separate.
 * Latency-budget proof: --candidate-delay-ms 2600 delays native results after real
 * selection; the candidate also uses --expect-skips. Accept bounded prompt latency
 * with recorded omissions, native-lease CPU/allocation, and unchanged fast recall.
 * providerStarted=false means caller admission may remain outstanding; that cold
 * sample does not claim complete settlement CPU. Warm samples require a native lease.
 * --edit-record <private record> changes an unselected record before each warm
 * recall to exercise vault invalidation instead of only whole-scan reuse.
 * Cold omissions are recorded separately. Explicit native retrieval then warms the
 * store outside timing; warm recall must succeed without the injected delay.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { onTrustedInternalDiagnosticEvent } from "../../src/infra/diagnostic-events.js";
import type { MemoryProviderHandle } from "../../src/plugins/memory-provider-runtime-types.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    "baseline-dir": { type: "string" },
    "reuse-fixture": { type: "boolean", default: false },
    "seed-only": { type: "boolean", default: false },
    records: { type: "string", default: "6000" },
    projects: { type: "string", default: "200" },
    "body-bytes": { type: "string", default: "1040" },
    sessions: { type: "string", default: "0" },
    "transcript-mib": { type: "string", default: "0" },
    iterations: { type: "string", default: "20" },
    mode: { type: "string", default: "timing" },
    "candidate-delay-ms": { type: "string", default: "0" },
    "expect-skips": { type: "boolean", default: false },
    "allow-skips": { type: "boolean", default: false },
    "edit-record": { type: "string" },
  },
});
assert(values.root, "--root must name an isolated synthetic fixture directory");
const root = path.resolve(values.root);
const count = Number(values.records);
const projects = Number(values.projects);
const bodyBytes = Number(values["body-bytes"]);
const sessions = Number(values.sessions);
const transcriptBytes = Number(values["transcript-mib"]) * 1024 * 1024;
const iterations = Number(values.iterations);
const candidateDelayMs = Number(values["candidate-delay-ms"]);
assert(Number.isSafeInteger(candidateDelayMs) && candidateDelayMs >= 0);
for (const n of [count, projects, iterations]) {
  assert(Number.isSafeInteger(n) && n > 0);
}
for (const n of [bodyBytes, sessions, transcriptBytes]) {
  assert(Number.isSafeInteger(n) && n >= 0);
}
assert(["timing", "allocation"].includes(values.mode));
process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
process.env.OPENCLAW_CONFIG_PATH = path.join(root, "openclaw.json");
process.env.OPENCLAW_AGENT_DIR = path.join(root, "state", "agents", "main", "agent");

const replacements = new Map([
  [
    new URL("../../src/agents/project-memory-bootstrap.ts", import.meta.url).href,
    "base-project-memory-bootstrap.ts",
  ],
  [new URL("../../src/plugins/memory-runtime.ts", import.meta.url).href, "base-memory-runtime.ts"],
  [
    new URL("../../src/plugins/memory-provider-adapter.ts", import.meta.url).href,
    "base-memory-provider-adapter.ts",
  ],
]);
const loadedReplacements = new Set<string>();
const ownerSources = Object.fromEntries(
  [...replacements].map(([url, file]) => [
    file,
    createHash("sha256")
      .update(
        readFileSync(
          values["baseline-dir"] ? path.join(values["baseline-dir"], file) : new URL(url),
        ),
      )
      .digest("hex"),
  ]),
);
const hooks = values["baseline-dir"]
  ? registerHooks({
      load(url, context, next) {
        const replacement = replacements.get(url);
        if (replacement) {
          loadedReplacements.add(replacement);
        }
        return replacement
          ? {
              format: "module",
              source: stripTypeScriptTypes(
                readFileSync(path.join(values["baseline-dir"]!, replacement), "utf8"),
              ),
              shortCircuit: true,
            }
          : next(url, context);
      },
    })
  : undefined;

const [
  { createKnowledgeMemoryRuntime },
  { Stores },
  { StoreRegistry },
  { parsePolicy },
  { createPluginRuntime },
  { createPluginRegistry },
  { createPluginRecord },
  { createPluginRegistryOwner },
  { withPluginRuntimeRegistryScope },
  { setRuntimeConfigSnapshot },
  { replaceSessionEntrySync },
  { resolveOpenClawAgentSqlitePath },
  { resolveMemoryAudienceFromEntry },
  { withDiagnosticsTimelineObserver },
  { prepareProjectMemoryBootstrap },
  { createTestPluginWorkAccess },
] = await Promise.all([
  import("../../extensions/knowledge/src/memory-provider.js"),
  import("../../extensions/knowledge/src/stores.js"),
  import("../../extensions/knowledge/src/store-registry.js"),
  import("../../extensions/knowledge/src/stores-config.js"),
  import("../../src/plugins/runtime/index.js"),
  import("../../src/plugins/registry.js"),
  import("../../src/plugins/loader-records.js"),
  import("../../src/plugins/runtime.js"),
  import("../../src/plugins/runtime/gateway-request-scope.js"),
  import("../../src/config/runtime-snapshot.js"),
  import("../../src/config/sessions/session-accessor.sqlite-entry-replace.js"),
  import("../../src/state/openclaw-agent-db.paths.js"),
  import("../../src/plugins/memory-audience.js"),
  import("../../src/infra/diagnostics-timeline.js"),
  import("../../src/agents/project-memory-bootstrap.js"),
  import("../../src/plugins/work-access-policy.test-support.js"),
]);

// Exclude module loading from cold provider/store startup and lifetime accounting.
await import("../../src/plugins/memory-runtime.js");

const cfg = {
  agents: {
    entries: { main: {} },
    defaults: { workspace: path.join(root, "workspace") },
  },
  plugins: {
    slots: { memory: "knowledge" },
    entries: { knowledge: { enabled: true, config: {} } },
  },
};
setRuntimeConfigSnapshot(cfg);
const vaultRoot = path.join(root, "vault");
let fixtureBytes = 0;
if (values["reuse-fixture"]) {
  const files = readdirSync(path.join(vaultRoot, "private")).filter((file) => file.endsWith(".md"));
  assert.equal(files.length, count, "reopened fixture must have the requested record count");
  fixtureBytes = files.reduce(
    (total, file) => total + statSync(path.join(vaultRoot, "private", file)).size,
    0,
  );
} else {
  mkdirSync(root, { recursive: true });
  writeFileSync(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(cfg));
  mkdirSync(path.join(vaultRoot, "private"), { recursive: true });
  const vaultId = "11111111-1111-4111-8111-111111111111";
  const publicationId = "22222222-2222-4222-8222-222222222222";
  writeFileSync(
    path.join(vaultRoot, "vault.json"),
    JSON.stringify({ format: "knowledge-vault-v2", vaultId, generation: 0, publicationId }),
  );
  for (let i = 0; i < count; i++) {
    const metadata = {
      format: "knowledge-record-v1",
      id: `fixture_${String(i).padStart(8, "0")}`,
      revision: 1,
      kind: "page",
      title: `Synthetic curated fact ${i}`,
      type: "note",
      scope: { visibility: "private" },
      recorded_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      lifecycle: "active",
      recall: {
        summary: `Synthetic project ${i % projects} fact ${i}: use the documented release procedure.`,
        projects: [`github.com/synthetic/project-${i % projects}`],
        importance: 10,
        approved_by: "owner-private",
        approved_at: "2026-01-01T00:00:00Z",
      },
    };
    const body = "Synthetic durable context. "
      .repeat(Math.ceil(bodyBytes / 27))
      .slice(0, bodyBytes);
    const content = `---\n${JSON.stringify(metadata)}\n---\n\n${body}\n`;
    writeFileSync(path.join(vaultRoot, "private", `${metadata.id}.md`), content);
    fixtureBytes += Buffer.byteLength(content);
  }
  const registrySeed = new StoreRegistry(path.join(process.env.OPENCLAW_STATE_DIR, "knowledge"));
  registrySeed.adopt("agent:main", {
    vaultId,
    publicationId,
    root: vaultRoot,
    statePath: path.join(root, "knowledge.sqlite"),
  });
  registrySeed.close();
}

const sessionKey = "agent:main:fixture";
const entry = {
  sessionId: "33333333-3333-4333-8333-333333333333",
  lifecycleRevision: "44444444-4444-4444-8444-444444444444",
  updatedAt: 1,
  chatType: "direct" as const,
};
if (!values["reuse-fixture"]) {
  if (sessions) {
    const { seedTeamShapeSessions } = await import("./team-shape-sessions.ts");
    await seedTeamShapeSessions({
      stateDir: process.env.OPENCLAW_STATE_DIR,
      sessions,
      retainedRuns: 0,
      transcriptBytes,
      longTranscriptEntries: 5_000,
      longTranscriptSessions: 4,
      seed: "project-memory-recall",
      now: Date.parse("2026-11-13T00:00:00Z"),
    });
  }
  replaceSessionEntrySync({ agentId: "main", sessionKey }, entry);
}
if (values["seed-only"]) {
  console.log(JSON.stringify({ count, projects, fixtureBytes, sessions, transcriptBytes }));
  process.exit(0);
}
const audience = await resolveMemoryAudienceFromEntry(
  {
    agentId: "main",
    sessionKey,
    sessionId: entry.sessionId,
    senderIsOwner: true,
    storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
  },
  entry,
);
if (audience.status !== "granted") {
  throw new Error(audience.reason);
}
const runtime = createPluginRuntime();
const workAccess = createTestPluginWorkAccess("knowledge");
const stores = new Stores(
  { runtime, registerWorkAccessPolicy: workAccess.register },
  parsePolicy({}),
  () => {},
);
const registry = createPluginRegistry({
  runtime,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  activateGlobalSideEffects: false,
});
const record = createPluginRecord({
  id: "knowledge",
  source: new URL("../../extensions/knowledge/index.ts", import.meta.url).pathname,
  origin: "bundled",
  enabled: true,
  configSchema: false,
});
record.kind = "memory";
record.memorySlotSelected = true;
registry.registry.plugins.push(record);
const nativeRuntime = createKnowledgeMemoryRuntime(stores);
let storagePhases = { queueMs: 0, operationMs: 0 };
const measuredRuntimes = new WeakSet();
const openStore = stores.open.bind(stores);
stores.open = async (...args) => {
  const opened = await openStore(...args);
  if (opened.kind === "ready" && !measuredRuntimes.has(opened.runtime)) {
    measuredRuntimes.add(opened.runtime);
    const enqueue = opened.runtime.enqueue.bind(opened.runtime);
    opened.runtime.enqueue = (check, operation) => {
      const queued = performance.now();
      return enqueue(check, async () => {
        const started = performance.now();
        storagePhases.queueMs += started - queued;
        try {
          return await operation();
        } finally {
          storagePhases.operationMs += performance.now() - started;
        }
      });
    };
  }
  return opened;
};
const pendingProviders = new Set<Promise<void>>();
let providerOpens = 0;
let candidateCalls = 0;
let delayEnabled = false;
registry.createApi(record, { config: cfg }).registerMemoryCapability({
  providerRuntime: {
    ...nativeRuntime,
    async open(params) {
      providerOpens++;
      const lifetime = Promise.withResolvers<void>();
      pendingProviders.add(lifetime.promise);
      const settled = () => {
        lifetime.resolve();
        pendingProviders.delete(lifetime.promise);
      };
      try {
        const opened = await nativeRuntime.open(params);
        if (!opened.provider) {
          settled();
          return opened;
        }
        const provider = opened.provider;
        const candidates = provider.candidates?.bind(provider);
        return {
          ...opened,
          provider: {
            ...provider,
            async close() {
              try {
                await provider.close();
              } finally {
                settled();
              }
            },
            ...(candidates
              ? {
                  async candidates(
                    request: Parameters<NonNullable<MemoryProviderHandle["candidates"]>>[0],
                  ) {
                    candidateCalls++;
                    const result = await candidates(request);
                    // Exercise a slow boundary without replacing real storage selection.
                    if (delayEnabled && candidateDelayMs) {
                      await delay(candidateDelayMs, undefined, { signal: params.context.signal });
                    }
                    return result;
                  },
                }
              : {}),
          },
        };
      } catch (error) {
        settled();
        throw error;
      }
    },
  },
});
const owner = createPluginRegistryOwner(registry.registry);
let active = true;
const context = {
  authority: {
    kind: "session" as const,
    sessionKey,
    sessionId: entry.sessionId,
    sandboxed: false,
    audience: audience.audience,
  },
  assertCurrent() {
    assert(active, "fixture authority revoked");
  },
};
let expected: string | undefined;
const run = async (cold = false) => {
  storagePhases = { queueMs: 0, operationMs: 0 };
  const phases: Record<string, number> = {};
  const opensBefore = providerOpens;
  const cpu = process.cpuUsage();
  const thread = process.threadCpuUsage();
  const started = performance.now();
  let skipDiagnosticCount = 0;
  const stopDiagnostics = onTrustedInternalDiagnosticEvent(
    (event) => {
      if (
        event.type === "diagnostic.phase.completed" &&
        event.name === "project-memory.recall" &&
        event.details?.outcome === "skipped"
      ) {
        skipDiagnosticCount++;
      }
    },
    { includeTrusted: ["diagnostic.phase.completed"] },
  );
  const lines = await withDiagnosticsTimelineObserver(
    (name, _attributes, duration) => {
      const phaseStart = performance.now();
      return () => {
        phases[name] = (phases[name] ?? 0) + (duration ?? performance.now() - phaseStart);
      };
    },
    () =>
      prepareProjectMemoryBootstrap({
        cfg,
        agentId: "main",
        activeProjectKeys: ["github.com/synthetic/project-0"],
        context,
      }),
  );
  const wallMs = performance.now() - started;
  // Include complete native lease settlement, including timed-out opens and cleanup.
  // If no lease started, caller admission can still be pending: report that gap.
  const providerStarted = providerOpens > opensBefore;
  await Promise.all(pendingProviders);
  stopDiagnostics();
  const settledMs = performance.now() - started;
  const used = process.cpuUsage(cpu);
  const main = process.threadCpuUsage(thread);
  if (!cold) {
    assert(providerStarted, "warm measurement must include a native provider lease");
  }
  const bytes = lines.join("\n");
  if (!cold && values["expect-skips"]) {
    assert.equal(bytes, "", "slow provider must omit project recall");
  } else if (bytes || (!cold && !values["allow-skips"])) {
    assert(
      bytes.includes("Synthetic project 0 fact 0"),
      "native provider must return the seeded project memory",
    );
    expected ??= bytes;
    assert.equal(bytes, expected, "project prompt bytes changed between preparations");
  }
  return {
    wallMs,
    settledMs,
    providerStarted,
    skipped: !bytes,
    skipDiagnosticCount,
    cpuMs: (used.user + used.system) / 1000,
    mainCpuMs: (main.user + main.system) / 1000,
    storagePhases: { ...storagePhases },
    phases,
  };
};
const inspector = new Session();
try {
  await withPluginRuntimeRegistryScope(registry.registry, async () => {
    const cold = await run(true);
    if (values["baseline-dir"]) {
      assert.equal(loadedReplacements.size, replacements.size);
    }
    // Explicit retrieval may warm the store even when optional cold recall timed out.
    // Keep this visible and outside warm measurements rather than hiding cold omissions.
    const warmupStart = performance.now();
    await workAccess.run(async () => {
      const warmup = await nativeRuntime.open({ cfg, agentId: "main", context });
      assert(typeof warmup.provider?.candidates === "function");
      try {
        const page = await warmup.provider.candidates({ kind: "project", limit: 48 });
        assert(page.hits.some((hit) => hit.excerpt.includes("Synthetic project 0 fact 0")));
      } finally {
        await warmup.provider.close();
      }
    });
    const explicitWarmupMs = performance.now() - warmupStart;
    delayEnabled = true;
    global.gc?.();
    if (values.mode === "allocation") {
      await startCollectedHeapSampling(inspector, 4096);
    }
    const warm = [];
    for (let i = 0; i < iterations; i++) {
      if (values["edit-record"]) {
        const file = path.join(vaultRoot, "private", values["edit-record"]);
        const raw = readFileSync(file, "utf8");
        writeFileSync(file, `${raw.trimEnd().replace(/ [AB]$/, "")} ${i % 2 ? "A" : "B"}\n`);
      }
      warm.push(await run());
    }
    let allocatedBytes: number | undefined;
    if (values.mode === "allocation") {
      const { profile } = await inspector.post("HeapProfiler.stopSampling");
      allocatedBytes = sumSampledHeapBytes(profile.head);
      inspector.disconnect();
    }
    console.log(
      JSON.stringify({
        mode: values.mode,
        baseline: values["baseline-dir"] ?? null,
        ownerSources,
        fixture: {
          count,
          projects,
          fixtureBytes,
          sessions,
          transcriptBytes,
          agentDatabaseBytes: statSync(resolveOpenClawAgentSqlitePath({ agentId: "main" })).size,
          reused: values["reuse-fixture"],
        },
        candidateDelayMs,
        candidateCalls,
        explicitWarmupMs,
        cold,
        warm,
        allocatedBytes,
        bytesPerOperation: allocatedBytes === undefined ? undefined : allocatedBytes / iterations,
        promptSha256: createHash("sha256")
          .update(expected ?? "")
          .digest("hex"),
        hostLoad: loadavg(),
        memory: process.memoryUsage(),
      }),
    );
  });
} finally {
  active = false;
  audience.release();
  hooks?.deregister();
  await owner.close();
  await stores.dispose();
  await workAccess.close();
}
