import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import fs, { readFileSync, writeFileSync } from "node:fs";
import type { HeapProfiler, Profiler } from "node:inspector";
import { Session } from "node:inspector/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getHeapSpaceStatistics, getHeapStatistics } from "node:v8";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.js";
import type { SubagentRunRecord } from "../../src/agents/subagents/registry/subagent-registry.types.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type { GatewayClient } from "../../src/gateway/server-methods/types.js";
import type { SessionListDiagnostics } from "../../src/gateway/session-list-diagnostics.types.js";
import type {
  GatewaySessionRow,
  SessionsListResult,
} from "../../src/gateway/session-utils.types.js";
import { createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";
import { generateTeamShapeStressFixture } from "./team-shape-stress-fixture.ts";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    "fixture-now": { type: "string" },
    sessions: { type: "string", default: "10800" },
    agents: { type: "string", default: "8" },
    iterations: { type: "string", default: "1200" },
    warmup: { type: "string", default: "48" },
    "updates-per-list": { type: "string", default: "33" },
    mode: { type: "string", default: "timing" },
    "running-candidates": { type: "boolean", default: false },
    reconciliation: { type: "boolean", default: false },
    "metadata-churn": { type: "boolean", default: false },
    "archived-sessions": { type: "string" },
    "row-updates-per-list": { type: "string", default: "0" },
    "row-update-population": { type: "string", default: "active" },
    "row-update-field": { type: "string", default: "updatedAt" },
    "cpu-profile": { type: "boolean", default: false },
    "count-visits": { type: "boolean", default: false },
    golden: { type: "string" },
    "sort-rows": { type: "string" },
    "sort-workload": { type: "boolean", default: false },
    "collector-presentation": { type: "boolean", default: false },
    "search-workload": { type: "boolean", default: false },
    "search-profile": { type: "boolean", default: false },
    "list-shape": { type: "string" },
    "archive-gateway": { type: "boolean", default: false },
    "archive-repetitions": { type: "string", default: "1" },
    "reuse-fixture": { type: "boolean", default: false },
    "acp-rows": { type: "boolean", default: false },
    "source-ref": { type: "string" },
    "identified-viewer": { type: "boolean", default: false },
    "plain-result": { type: "boolean", default: false },
    "search-discovery": { type: "boolean", default: false },
    "list-tool": { type: "boolean", default: false },
    "retained-profile": { type: "boolean", default: false },
    "search-fts": { type: "boolean", default: false },
    "search-query": { type: "string", default: "searchwalkcommon" },
    "search-concurrency": { type: "string", default: "1" },
    "active-runs": { type: "string", default: "0" },
    "runtime-auth-snapshots": { type: "boolean", default: false },
    "rpc-per-minute": { type: "string" },
    "count-path-calls": { type: "boolean", default: false },
  },
});
assert(values["state-dir"], "--state-dir must name a new synthetic directory");
assert(values.mode === "timing" || values.mode === "allocation" || values.mode === "verify");
assert(!values["cpu-profile"] || values.mode === "timing", "Separate CPU and heap sampling");
assert(!values["retained-profile"] || values.mode === "allocation");
assert(global.gc, "Run with --expose-gc");
assert(!values["count-path-calls"] || values.mode === "verify");
assert(
  !values["count-visits"] || values.mode === "verify",
  "Work-count instrumentation is not a timing/allocation run",
);
const readSource = (file: string) =>
  values["source-ref"] && values["source-ref"] !== "working-tree"
    ? execFileSync("git", ["show", `${values["source-ref"]}:${file}`], { encoding: "utf8" })
    : readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
if (values["source-ref"]) {
  const sources = new Map(
    [
      "src/agents/agent-runtime-metadata.ts",
      "src/agents/auth-profiles/runtime-snapshot-selection.ts",
      "src/agents/auth-profiles/runtime-snapshots.ts",
      "src/agents/model-runtime-aliases.ts",
      "src/gateway/session-runtime-resolution.ts",
      "src/gateway/session-utils-projection.ts",
      "src/gateway/session-utils-model.ts",
      "src/gateway/session-utils-row.ts",
      "src/gateway/worker-environments/placement-session-runtime.ts",
      "src/gateway/session-row-model-facts.ts",
      "src/gateway/session-row-projection-archive.ts",
      "src/gateway/session-row-projection-context.ts",
      "src/gateway/session-row-projection-record.ts",
      "src/gateway/session-row-projection-materialize.ts",
      "src/gateway/session-row-projection-refresh.ts",
      "src/gateway/session-utils-list.ts",
      "src/gateway/session-row-selection.ts",
      "src/gateway/session-list-view-cache.ts",
      "src/gateway/session-sharing-read.ts",
      "src/gateway/session-row-presentation.ts",
      "src/gateway/session-row-projection-revisions.ts",
      "src/gateway/session-row-projection.ts",
      "src/gateway/session-row-projection-publication.ts",
      "src/gateway/session-row-publication.ts",
      "src/agents/tools/sessions-search-tool.ts",
      "src/agents/tools/sessions-list-tool.ts",
      "src/agents/tools/embedded-gateway-stub.ts",
      "src/gateway/session-list-filters.ts",
      "src/gateway/session-list-order.ts",
    ].map((file) => [new URL(`../../${file}`, import.meta.url).href, readSource(file)]),
  );
  registerHooks({
    load(url, context, nextLoad) {
      const source = sources.get(url);
      return source === undefined
        ? nextLoad(url, context)
        : { format: "module-typescript", source, shortCircuit: true };
    },
  });
}
const integer = (
  name:
    | "sessions"
    | "agents"
    | "iterations"
    | "rpc-per-minute"
    | "warmup"
    | "updates-per-list"
    | "active-runs"
    | "archived-sessions"
    | "archive-repetitions"
    | "row-updates-per-list",
  min = 1,
) => parseStrictIntegerOption({ raw: values[name], label: `--${name}`, min, fallback: min });
const sessions = integer("sessions", values["list-shape"] ? 200 : 100);
const agents = integer("agents", 4);
const iterations = integer("iterations");
const rpcInterval = values["rpc-per-minute"] ? 60_000 / integer("rpc-per-minute") : 0;
const warmup = integer("warmup", 0);
const updatesPerList = integer("updates-per-list", 0);
const activeRuns = integer("active-runs", 0);
const archivedSessions =
  values["archived-sessions"] === undefined ? undefined : integer("archived-sessions", 0);
const rowUpdatesPerList = integer("row-updates-per-list", 0);
assert(archivedSessions === undefined || archivedSessions <= sessions);
assert(["active", "archived", "mixed"].includes(values["row-update-population"]));
assert(["updatedAt", "inputTokens", "mixed"].includes(values["row-update-field"]));
const root = path.resolve(values["state-dir"]);
const presentationSourceHash = createHash("sha256")
  .update(readSource("src/gateway/session-row-presentation.ts"))
  .digest("hex");
const filterSourceHash = createHash("sha256")
  .update(readSource("src/gateway/session-list-filters.ts"))
  .digest("hex");
const discoverySourceHash = values["search-discovery"]
  ? createHash("sha256")
      .update(readSource("src/agents/tools/sessions-search-tool.ts"))
      .digest("hex")
  : undefined;
const anchor = parseStrictIntegerOption({
  raw: values["fixture-now"],
  label: "--fixture-now",
  min: 1,
  fallback: Date.UTC(2026, 9, 25),
});
const siblingSessions = values["list-shape"] ? Math.floor(sessions / (agents * 2)) : 0;
if (values["reuse-fixture"]) {
  const previous = JSON.parse(readFileSync(path.join(root, "result.json"), "utf8"));
  assert.equal(previous.sessions, sessions);
  assert.equal(previous.agents, agents);
  assert.equal(previous.listShape, values["list-shape"]);
  assert.equal(previous.acpRows === true, values["acp-rows"]);
  assert.equal(previous.archivedSessions, archivedSessions);
  assert.equal(previous.rowUpdatesPerList ?? 0, 0, "Reuse starts from an unmodified row fixture");
  assert(values["list-shape"], "Reuse requires a completed shape workload");
  assert(
    !previous.metadataChurn &&
      !previous.reconciliation &&
      previous.updatesPerList === 0 &&
      !values["metadata-churn"] &&
      !values.reconciliation &&
      updatesPerList === 0,
    "Reuse requires non-mutating runs with --updates-per-list 0",
  );
}
const fixture = values["reuse-fixture"]
  ? {
      summary: JSON.parse(readFileSync(path.join(root, "team-shape-summary.json"), "utf8")),
      env: {
        ...createGatewayBenchEnv(path.join(root, "home"), path.join(root, "openclaw.json"), {
          startupTrace: false,
        }),
        OPENCLAW_STATE_DIR: root,
        TMPDIR: path.join(root, "tmp"),
        TMP: path.join(root, "tmp"),
        TEMP: path.join(root, "tmp"),
        USERPROFILE: path.join(root, "home"),
        OPENCLAW_PROFILE: "team-shape-40984",
        OPENCLAW_SKIP_CHANNELS: "1",
      },
    }
  : await generateTeamShapeStressFixture({
      stateDir: root,
      port: 40984,
      seed: 224,
      now: anchor,
      sessions: sessions - siblingSessions * (agents - 1),
      transcriptMiB: 0,
    });
assert.equal(
  fixture.summary.now,
  anchor,
  "Use the same --fixture-now as the original synthetic fixture",
);
const archiveQuery =
  values["search-query"] === "searchwalkcommon" ? "investigation" : values["search-query"];
process.env = {
  ...fixture.env,
  ...(values["archive-gateway"] && process.env.HTTPS_PROXY
    ? { HTTPS_PROXY: process.env.HTTPS_PROXY }
    : {}),
};
if (values["archive-gateway"]) {
  assert(values["reuse-fixture"] && values["list-shape"] === "archive-title");
  const { measureArchiveTitleGateway } = await import("./session-archive-title-gateway.ts");
  await measureArchiveTitleGateway({
    root,
    search: archiveQuery,
    verify: values.mode === "verify",
    repetitions: integer("archive-repetitions"),
  });
  process.exit(0);
}
const cfg: OpenClawConfig = JSON.parse(readFileSync(process.env.OPENCLAW_CONFIG_PATH!, "utf8"));
const siblings = Array.from(
  { length: agents - 1 },
  (_, index) =>
    ["reviewer", "researcher", "planner", "builder", "tester", "writer", "helper"][index] ??
    `synthetic-${index + 1}`,
);
if (siblingSessions && !values["reuse-fixture"]) {
  for (const agentId of siblings) {
    cfg.agents!.entries![agentId] = { workspace: path.join(root, "workspace", agentId) };
  }
  writeFileSync(process.env.OPENCLAW_CONFIG_PATH!, JSON.stringify(cfg));
}
const [
  config,
  memory,
  registry,
  publications,
  sessionEntries,
  changes,
  projections,
  lists,
  foreground,
  plugins,
  pluginRegistry,
  agentDb,
  stateDb,
  workMetrics,
] = await Promise.all([
  import("../../src/config/runtime-snapshot.js"),
  import("../../src/agents/subagents/registry/subagent-registry-memory.js"),
  import("../../src/infra/agent-run-registry.js"),
  import("../../src/agents/subagents/registry/subagent-registry-publication.js"),
  import("../../src/config/sessions/session-accessor.js"),
  import("../../src/sessions/session-row-changes.js"),
  import("../../src/gateway/session-row-projection.js"),
  import("../../src/gateway/session-utils-list.js"),
  import("../../src/gateway/session-projection-work.js"),
  import("../../src/plugins/runtime.js"),
  import("../../src/plugins/registry-empty.js"),
  import("../../src/state/openclaw-agent-db.js"),
  import("../../src/state/openclaw-state-db.js"),
  import("../../src/infra/gateway-work-metrics.js"),
]);
const { filterSessionEntries } = await import("../../src/gateway/session-list-filters.js");
if (values["search-workload"]) {
  const main = cfg.agents?.entries?.main;
  assert(main);
  main.identity = { name: "Synthetic Explorer" };
  main.model = "openai/gpt-4.1";
}
if (values["search-discovery"]) {
  cfg.tools = { sessions: { visibility: "all" }, agentToAgent: { enabled: true } };
}
if (values["runtime-auth-snapshots"]) {
  cfg.agents!.defaults!.model = { primary: "auth-snapshot/fixture" };
  cfg.models = {
    providers: {
      "auth-snapshot": {
        baseUrl: "https://example.invalid/v1",
        models: [],
        agentRuntime: { id: "auto" },
      },
    },
  };
  const { resolveAgentDir } = await import("../../src/agents/agent-scope-config.js");
  const { prepareSharedAuthStoreOwnership } =
    await import("../../src/agents/auth-profiles/path-resolve.async.js");
  const { replaceRuntimeAuthProfileStoreSnapshotsAsync } =
    await import("../../src/agents/auth-profiles/runtime-snapshots.js");
  await prepareSharedAuthStoreOwnership();
  await replaceRuntimeAuthProfileStoreSnapshotsAsync(
    ["main", ...siblings].map((agentId) => ({
      agentDir: resolveAgentDir(cfg, agentId),
      store: {
        version: 1,
        profiles: {
          "auth-snapshot:fixture": { type: "api_key", provider: "auth-snapshot", key: agentId },
        },
        order: { "auth-snapshot": ["auth-snapshot:fixture"] },
      },
    })),
  );
}
config.setRuntimeConfigSnapshot(cfg);
if (siblingSessions && !values["reuse-fixture"]) {
  const { writeSessionEntry } =
    await import("../../src/config/sessions/session-accessor.sqlite-entry-store.js");
  for (const agentId of siblings) {
    agentDb.runOpenClawAgentWriteTransaction(
      (database) => {
        for (let index = 0; index < siblingSessions; index++) {
          writeSessionEntry(database, `agent:${agentId}:dashboard:fixture-${index}`, {
            sessionId: `${agentId}-${index}`,
            updatedAt: anchor - index * 1000,
            label: `Synthetic ${agentId} dashboard ${index}`,
            status: "done",
            ...(index % 5 === 0 ? { archivedAt: anchor - index * 1000 } : {}),
          });
        }
      },
      { agentId },
    );
  }
}
if (archivedSessions !== undefined && !values["reuse-fixture"]) {
  const { readSessionEntryStore, writeSessionEntry } =
    await import("../../src/config/sessions/session-accessor.sqlite-entry-store.js");
  let index = 0;
  for (const agentId of ["main", ...siblings]) {
    agentDb.runOpenClawAgentWriteTransaction(
      (database) => {
        for (const [key, entry] of Object.entries(readSessionEntryStore(database))) {
          const archived =
            Math.floor(((index + 1) * archivedSessions) / sessions) >
            Math.floor((index * archivedSessions) / sessions);
          writeSessionEntry(database, key, { ...entry, archivedAt: archived ? anchor : undefined });
          index++;
        }
      },
      { agentId },
    );
  }
  assert.equal(index, sessions, "Archive fixture must include every seeded row");
}
if (values["search-fts"] && !values["reuse-fixture"]) {
  assert(values["search-discovery"], "--search-fts requires --search-discovery");
  const { readSessionEntryStore } =
    await import("../../src/config/sessions/session-accessor.sqlite-entry-store.js");
  const { appendTranscriptMessage } =
    await import("../../src/config/sessions/session-accessor.sqlite-transcript-write.js");
  for (const agentId of ["main", ...siblings]) {
    const entries = agentDb.runOpenClawAgentWriteTransaction(
      (database) => Object.entries(readSessionEntryStore(database)),
      { agentId },
    );
    for (const [index, [sessionKey, entry]] of entries.entries()) {
      await appendTranscriptMessage(
        { agentId, sessionKey, sessionId: entry.sessionId },
        {
          message: {
            role: "user",
            content: [
              {
                type: "text",
                text: `searchwalkcommon synthetic transcript ${index % 1000 === 0 ? "searchwalkrare 明天下午开会讨论" : "ordinary"}`,
              },
            ],
          },
        },
      );
    }
    console.error(`Seeded FTS for ${agentId}: ${entries.length} transcripts`);
  }
}
plugins.setActivePluginRegistry(pluginRegistry.createEmptyPluginRegistry());
const releaseForeground = foreground.retainSessionListForegroundWork();
const inspector = new Session();
let connected = false;
let projection: Awaited<ReturnType<typeof projections.createSessionRowProjection>> | undefined;
let stateOwner:
  | ReturnType<typeof import("../../src/infra/gateway-state-owner.js").acquireGatewayStateOwner>
  | undefined;
const claims = new Map<string, string>();
const active: SubagentRunRecord[] = [];
const realNow = Date.now;
let clock = anchor;
Date.now = () => clock;

const cases: SessionsListParams[] = [];
const profileId = "team-shape-profile-0";
const viewer: GatewayClient | undefined =
  values["sort-workload"] || values["collector-presentation"] || values["identified-viewer"]
    ? {
        connect: {
          minProtocol: PROTOCOL_VERSION,
          maxProtocol: PROTOCOL_VERSION,
          client: {
            id: "openclaw-control-ui",
            version: "bench",
            platform: "bench",
            mode: "webchat",
          },
          role: "operator",
          scopes: [
            "operator.read",
            "operator.write",
            ...(values["collector-presentation"] ? ["operator.admin"] : []),
          ],
        },
        authenticatedUserProfile: {
          profileId,
          displayName: null,
          hasAvatar: false,
          updatedAt: anchor,
        },
        preparedSessionProfile: { profileId, aliases: new Set([profileId]), role: null },
      }
    : undefined;
for (const archived of [false, true, "all"] as const) {
  for (const agentId of ["main", undefined]) {
    for (const offset of [0, 50]) {
      cases.push({
        source: "sidebar",
        rowMode: "sidebar",
        agentId,
        configuredAgentsOnly: true,
        limit: 100,
        offset,
        archived,
        excludeDock: true,
      });
    }
  }
}
cases.push(
  { source: "agent-roster", rowMode: "sidebar", archived: "all", limit: 50 },
  {
    source: "agent-roster",
    rowMode: "sidebar",
    archived: "all",
    limit: 50,
    includeOwnerSessionCounts: true,
  },
  { source: "sessions-page", rowMode: "compact", archived: "all", includePeople: true, limit: 50 },
  { source: "sessions-page", agentId: "reviewer", limit: 50 },
);
if (values["sort-workload"]) {
  cases.push(
    { source: "sidebar", rowMode: "sidebar", ownerFirst: true },
    { source: "sidebar", rowMode: "sidebar", involvingMe: true },
    { source: "sidebar", rowMode: "sidebar", activeMinutes: 7 * 24 * 60 },
    { source: "sidebar", rowMode: "sidebar", sortBy: "activity" },
    { source: "sidebar", rowMode: "sidebar", sortBy: "lastInteractionAt" },
  );
  for (const query of cases) {
    query.limit = 200;
  }
}

if (values["running-candidates"]) {
  cases.splice(0, cases.length, {
    source: "agent-roster",
    rowMode: "sidebar",
    archived: "all",
    limit: 50,
    includeOwnerSessionCounts: true,
    excludeSubagents: true,
  });
}

if (values["search-workload"]) {
  cases.length = 0;
  for (const search of [
    "investigation 123",
    "Explorer",
    "gpt-4.1",
    "running",
    "idle",
    "zz-no-match",
  ]) {
    cases.push({
      source: "agent-roster",
      rowMode: "sidebar",
      archived: "all",
      limit: 50,
      search,
      ...(values["search-profile"] ? { involvingProfileId: profileId } : {}),
    });
  }
}

if (values.mode === "verify") {
  let seed = 224;
  const choose = <T>(items: readonly T[]): T => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return items[seed % items.length]!;
  };
  for (let index = 0; index < 96; index++) {
    cases.push({
      source: choose(["sidebar", "agent-roster", "dashboard"] as const),
      rowMode: choose(["sidebar", "compact", "dashboard"] as const),
      agentId: choose([undefined, "main", "reviewer", "researcher"]),
      archived: choose([false, true, "all"] as const),
      limit: choose([1, 7, 25, 100]),
      offset: choose([0, 1, 49, 100, 500, 5000]),
      sortBy: choose(["updatedAt", "lastInteractionAt", "activity"] as const),
      activeMinutes: choose([undefined, 1, 60]),
      configuredAgentsOnly: choose([false, true]),
      includePeople: choose([false, true]),
      includeOwnerSessionCounts: choose([false, true]),
      excludeSubagents: choose([false, true]),
      excludeCron: choose([false, true]),
      includeGlobal: choose([false, true]),
      includeUnknown: choose([false, true]),
    });
  }
}

if (values["list-shape"] && values["list-shape"] !== "mixed") {
  const shapes: Record<string, SessionsListParams> = {
    default: {},
    archived: { archived: true },
    "archive-title": {
      source: "command-palette",
      rowMode: "compact",
      search: archiveQuery,
      searchTitlesOnly: true,
      limit: 3,
      archived: true,
    },
    all: { archived: "all" },
    sidebar: { source: "sidebar", rowMode: "sidebar", limit: 100, archived: false },
    full: { source: "sessions-page", limit: 100, archived: "all" },
    people: { source: "sessions-page", includePeople: true, limit: 100, archived: "all" },
    search: { source: "sessions-page", search: "dashboard", limit: 100, archived: "all" },
    "runtime-search": { source: "sessions-page", search: "openclaw", limit: 100, archived: "all" },
    agent: { source: "sessions-page", agentId: "reviewer", limit: 100, archived: false },
  };
  const query = shapes[values["list-shape"]];
  assert(query, "Unknown --list-shape");
  cases.splice(0, cases.length, query);
}

function canonicalResult(result: SessionsListResult | GatewaySessionRow): string {
  const omitted = new Set(["ts", "rowsRevision", "rowRevision", "runtimeMs", "snapshotAt"]);
  return JSON.stringify(result, (key, value: unknown) => {
    if (omitted.has(key)) {
      return undefined;
    }
    if (typeof value === "string") {
      return value.replaceAll(root, "<synthetic-state>");
    }
    return value;
  });
}

function sampledBytes(profile: HeapProfiler.SamplingHeapProfile) {
  let total = 0;
  let prepared = 0;
  let roster = 0;
  let list = 0;
  let sidebarShare = 0;
  let sort = 0;
  let comparator = 0;
  const visit = (
    node: HeapProfiler.SamplingHeapProfileNode,
    inPrepared = false,
    inRoster = false,
    inList = false,
    inSort = false,
    inComparator = false,
    inSidebarShare = false,
  ) => {
    const preparedFrame = inPrepared || node.callFrame.functionName === "withPreparedExactRows";
    const rosterFrame = inRoster || node.callFrame.functionName === "withAgentRosterFactsBatch";
    const listFrame = inList || node.callFrame.functionName === "listProjectedSessions";
    const sortFrame = inSort || node.callFrame.functionName === "sortAndLimitSessionEntries";
    const comparatorFrame =
      inComparator || node.callFrame.functionName === "compareSessionEntryPairs";
    const sidebarShareFrame =
      inSidebarShare || node.callFrame.functionName === "shareSidebarSessionRows";
    total += node.selfSize;
    prepared += preparedFrame ? node.selfSize : 0;
    roster += rosterFrame ? node.selfSize : 0;
    list += listFrame ? node.selfSize : 0;
    sort += sortFrame ? node.selfSize : 0;
    comparator += comparatorFrame ? node.selfSize : 0;
    sidebarShare += sidebarShareFrame ? node.selfSize : 0;
    for (const child of node.children) {
      visit(
        child,
        preparedFrame,
        rosterFrame,
        listFrame,
        sortFrame,
        comparatorFrame,
        sidebarShareFrame,
      );
    }
  };
  visit(profile.head);
  return { total, prepared, roster, list, sort, comparator, sidebarShare };
}

function sampledCpu(profile: Profiler.Profile) {
  const targets = new Set([
    "withPreparedExactRows",
    "withAgentRosterFactsBatch",
    "selectPage",
    "matchesSearch",
    "filterSessionEntries",
    "matchesSessionArchiveFilter",
    "readSessionRowModelFacts",
    "prepareSessionRowModelSearch",
    "resolveGatewaySessionThinkingProjectionInternal",
    "resolveAvailableAgentHarnessPolicy",
    "projectGatewaySessionRunState",
    "shareSidebarSessionRows",
  ]);
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parents = new Map(
    profile.nodes.flatMap((node) => (node.children ?? []).map((id) => [id, node.id] as const)),
  );
  const selfMicros: Record<string, number> = {};
  const inclusiveMicros: Record<string, number> = {};
  const weights = new Map<number, number>();
  for (const [index, id] of (profile.samples ?? []).entries()) {
    weights.set(id, (weights.get(id) ?? 0) + (profile.timeDeltas?.[index] ?? 0));
  }
  for (const [id, weight] of weights) {
    const seen = new Set<string>();
    let current: number | undefined = id;
    while (current !== undefined) {
      const frame = nodes.get(current)?.callFrame;
      const name = frame?.functionName;
      if (
        name &&
        (targets.has(name) ||
          (name === "entries" && frame.url.endsWith("/session-row-selection.ts")))
      ) {
        seen.add(name);
        if (current === id) {
          selfMicros[name] = (selfMicros[name] ?? 0) + weight;
        }
      }
      current = parents.get(current);
    }
    for (const name of seen) {
      inclusiveMicros[name] = (inclusiveMicros[name] ?? 0) + weight;
    }
  }
  return { selfMicros, inclusiveMicros };
}

try {
  if (values["search-discovery"] || values["runtime-auth-snapshots"]) {
    const { acquireGatewayStateOwner } = await import("../../src/infra/gateway-state-owner.js");
    const { defaultPayload } = await import("../../src/infra/gateway-state-owner-record.js");
    const { resolveOpenClawStateSqlitePath } =
      await import("../../src/state/openclaw-state-db.paths.js");
    const databasePath = resolveOpenClawStateSqlitePath();
    stateOwner = acquireGatewayStateOwner({
      databasePath,
      payload: { ...defaultPayload(databasePath), role: "gateway" },
    });
  }
  projection = await projections.createSessionRowProjection({ cfg, modelCatalog: [] });
  await projection.ensureMaterialized();
  if (values["acp-rows"]) {
    const { writeAcpSessionMetaForMigration } =
      await import("../../src/acp/runtime/session-meta.js");
    const { buildAcpDatabaseSessionKey } =
      await import("../../src/acp/runtime/session-meta-keys.js");
    const entries = projection.selectEntries().toSorted((a, b) => a.key.localeCompare(b.key));
    stateDb.runOpenClawStateWriteTransaction((database) => {
      for (const [index, row] of entries.entries()) {
        if (index % 3 || !row.entry) {
          continue;
        }
        writeAcpSessionMetaForMigration({
          database,
          sessionKey: buildAcpDatabaseSessionKey(row.key, row.agentId),
          sessionId: row.entry.sessionId,
          lifecycleRevision: row.entry.lifecycleRevision,
          meta: {
            backend: "acpx",
            agent: row.agentId,
            runtimeSessionName: row.key,
            mode: "persistent",
            state: "idle",
            lastActivityAt: anchor,
          },
        });
      }
    });
    await projection.ensureMaterialized();
  }
  const archivePopulation =
    archivedSessions === undefined
      ? undefined
      : projection.selectEntries({ sortBy: null }).reduce(
          (counts, row) => {
            counts[row.entry?.archivedAt === undefined ? "active" : "archived"]++;
            return counts;
          },
          { active: 0, archived: 0 },
        );
  if (archivePopulation) {
    assert.deepEqual(archivePopulation, {
      active: sessions - archivedSessions!,
      archived: archivedSessions,
    });
  }
  const searchIdentities = values["search-workload"]
    ? await lists.prepareSessionSearchIdentityNames(projection, {})
    : undefined;
  const rows = projection.selectEntries({ agentId: "main" });
  if (values["sort-rows"]) {
    writeFileSync(
      path.resolve(values["sort-rows"]),
      JSON.stringify(rows.filter((row) => row.entry).map((row) => [row.key, row.entry])),
    );
  }
  const children = rows
    .filter((row) => row.key.startsWith("agent:main:subagent:"))
    .slice(0, Math.max(8, activeRuns));
  const collectorParent = fixture.summary.stressTargets?.[0]?.sessionKey;
  const parent = rows.find(
    (row) =>
      row.entry &&
      (values["collector-presentation"]
        ? row.key === collectorParent
        : row.key.startsWith("agent:main:dashboard:")),
  );
  assert(parent && children.length > 0, "Team fixture must contain child and dashboard rows");
  const requesterParents = values["running-candidates"]
    ? rows.filter(
        (row) =>
          row.key.startsWith("agent:main:dashboard:") &&
          row.entry &&
          row.entry.archivedAt === undefined,
      )
    : [parent];
  assert(requesterParents.length > 0, "Running candidates require unarchived parent rows");
  for (const [index, child] of children.entries()) {
    assert(child.entry);
    const requesterParent = requesterParents[index % requesterParents.length]!;
    active.push({
      runId: `prepared-list-live-${index}`,
      childSessionKey: child.key,
      childAgentId: "main",
      childSessionIdentity: { sessionId: child.entry.sessionId },
      requesterSessionKey: requesterParent.key,
      requesterAgentId: "main",
      requesterDisplayKey: requesterParent.key,
      controllerSessionKey: requesterParent.key,
      task: "Synthetic list preparation churn",
      cleanup: "keep",
      generation: 1,
      createdAt: clock,
      execution: {
        status: "terminal",
        startedAt: clock,
        endedAt: clock,
        outcome: { status: "ok" },
      },
      delivery: { status: "not_required" },
    });
  }
  const unrelated = rows.find((row) => row.entry?.archivedAt !== undefined);
  assert(unrelated?.entry, "Team fixture must contain archived rows");
  const metadataTargets = rows
    .filter((row) => row.entry && row.entry.archivedAt === undefined)
    .slice(0, 64);
  const rowTargets = rowUpdatesPerList
    ? projection
        .selectEntries({ sortBy: null })
        .filter(
          (row) =>
            row.entry &&
            (values["row-update-population"] === "mixed" ||
              (row.entry.archivedAt !== undefined) ===
                (values["row-update-population"] === "archived")),
        )
    : [];
  assert(!rowUpdatesPerList || rowTargets.length);
  let rowUpdates = 0;
  let updates = 0;
  const update = () => {
    const index = updates % active.length;
    const previous = active[index]!;
    const claim = claims.get(previous.runId);
    if (claim) {
      registry.releaseAgentRunContext(previous.runId, claim);
      claims.delete(previous.runId);
    }
    const running = Math.floor(updates / active.length) % 2 === 0;
    const next: SubagentRunRecord = {
      ...previous,
      execution: running
        ? { status: "running", startedAt: clock }
        : { status: "terminal", startedAt: clock - 500, endedAt: clock, outcome: { status: "ok" } },
      cleanupCompletedAt: running ? undefined : clock,
    };
    memory.subagentRuns.set(next.runId, next);
    if (running) {
      const token = registry.claimAgentRunContext(
        next.runId,
        {
          agentId: "main",
          sessionKey: next.childSessionKey,
          sessionId: next.childSessionIdentity?.sessionId,
          lifecycleStartedAt: clock,
          projectSessionActive: true,
          isControlUiVisible: true,
        },
        { trackOwner: true, ownsContext: true },
      );
      assert(token);
      claims.set(next.runId, token);
    }
    active[index] = next;
    publications.publishSubagentRunChanges([next.childSessionKey], [next.runId]);
    updates++;
  };
  assert(activeRuns <= active.length, "Fixture must contain enough children for --active-runs");
  for (let index = 0; index < activeRuns; index++) {
    update();
  }
  let discovery:
    | { pages: number; rows: number; keys: number; digest: string; dashboardDigest?: string }
    | undefined;
  const readList = (opts: SessionsListParams) =>
    lists.listProjectedSessions({
      projection: projection!,
      opts,
      client: viewer,
      acceptsSerializedJson: !values["plain-result"],
    });
  const { createSessionsSearchTool } = values["search-discovery"]
    ? await import("../../src/agents/tools/sessions-search-tool.js")
    : { createSessionsSearchTool: undefined };
  const embedded =
    values["search-discovery"] || values["runtime-auth-snapshots"] || values["list-tool"]
      ? await import("../../src/agents/tools/embedded-gateway-stub.js")
      : undefined;
  const searchConcurrency = parseStrictIntegerOption({
    raw: values["search-concurrency"],
    label: "--search-concurrency",
    fallback: 1,
    min: 1,
  });
  const searchPhases: {
    listMs: number;
    searchMs: number;
    chunks: number[];
    pages: number;
    candidates: number;
    resultDigest: string;
  }[] = [];
  const workerPhases: Record<string, { count: number; queueMs: number; durationMs: number }> = {};
  const { onWorkerRequestMetrics } = await import("../../src/infra/worker-request-diagnostics.js");
  const stopWorkerMetrics = onWorkerRequestMetrics(
    (kind, requestClass, phase, _depth, queueMs, durationMs) => {
      const key = `${kind}:${requestClass}`;
      const metric = (workerPhases[key] ??= { count: 0, queueMs: 0, durationMs: 0 });
      if (phase === "completed") {
        metric.count++;
        metric.durationMs += durationMs ?? 0;
      } else if (phase === "started") {
        metric.queueMs += queueMs ?? 0;
      }
    },
  );
  const releaseEmbedded = embedded?.bindEmbeddedSessionRowProjection(Promise.resolve(projection!));
  const listTools =
    values["list-tool"] && embedded
      ? await (async () => {
          const { createSessionsListTool } =
            await import("../../src/agents/tools/sessions-list-tool.js");
          return Array.from({ length: searchConcurrency }, (_, index) =>
            createSessionsListTool({
              config: cfg,
              agentSessionKey: `agent:${["main", ...siblings][index % agents]}:inventory-caller-${index}`,
              callGateway: embedded.createEmbeddedCallGateway(),
              requireSessionReadOwner: true,
            }),
          );
        })()
      : undefined;
  let listToolDigest: string | undefined;
  const authSnapshotGateway = values["runtime-auth-snapshots"]
    ? embedded?.createEmbeddedCallGateway()
    : undefined;
  const readOne = async (index: number) => {
    if (authSnapshotGateway) {
      return authSnapshotGateway<SessionsListResult>({
        method: "sessions.list",
        params: cases[index % cases.length],
      });
    }
    if (!createSessionsSearchTool || !embedded) {
      return readList(cases[index % cases.length]!);
    }
    const gateway = embedded.createEmbeddedCallGateway();
    let last: SessionsListResult | undefined;
    let pages = 0;
    let returned = 0;
    let listMs = 0;
    const chunks: number[] = [];
    const keys: string[] = [];
    const dashboards = values.mode === "verify" ? createHash("sha256") : undefined;
    const tool = createSessionsSearchTool({
      config: {
        ...cfg,
        tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
      },
      agentId: "main",
      agentSessionKey: "agent:main:main",
      callGateway: async <T>(request: { method: string; params?: unknown }): Promise<T> => {
        if (request.method === "sessions.list") {
          const started = performance.now();
          last = await gateway<SessionsListResult>(request);
          listMs += performance.now() - started;
          dashboards?.update(canonicalResult(last));
          pages++;
          returned += last.sessions.length;
          return last as T;
        }
        if (request.method === "sessions.describe") {
          return gateway<T>(request);
        }
        assert.equal(request.method, "sessions.search");
        const params = request.params as { sessionKeys?: string[] };
        keys.push(...(params.sessionKeys ?? []));
        if (!values["search-fts"]) {
          return { results: [] } as T;
        }
        const started = performance.now();
        try {
          return await gateway<T>(request);
        } finally {
          chunks.push(performance.now() - started);
        }
      },
    });
    const result = await tool.execute("synthetic-discovery", { query: values["search-query"] });
    if (values["search-fts"]) {
      searchPhases.push({
        listMs,
        searchMs: chunks.reduce((sum, ms) => sum + ms, 0),
        chunks,
        pages,
        candidates: keys.length,
        resultDigest: createHash("sha256").update(JSON.stringify(result)).digest("hex"),
      });
    }
    discovery = {
      pages,
      rows: returned,
      keys: keys.length,
      digest: createHash("sha256").update(JSON.stringify(keys.toSorted())).digest("hex"),
      dashboardDigest: dashboards?.digest("hex"),
    };
    return (
      last ??
      ({
        ts: anchor,
        path: "synthetic-search",
        count: 0,
        totalCount: 0,
        defaults: { modelProvider: null, model: null, contextTokens: null },
        sessions: [],
      } satisfies SessionsListResult)
    );
  };
  const read = async (index: number): Promise<SessionsListResult> => {
    if (listTools) {
      const results = await Promise.all(
        listTools.map((tool) =>
          tool.execute("synthetic-inventory", { agentId: "reviewer", search: "dashboard" }),
        ),
      );
      const result = results[0]!.details as Pick<SessionsListResult, "count" | "sessions">;
      assert(result.count > 0);
      if (listToolDigest === undefined) {
        listToolDigest = createHash("sha256")
          .update(JSON.stringify(results[0]!.content))
          .digest("hex");
      }
      return { ...result, totalCount: result.count } as SessionsListResult;
    }
    const results = await Promise.all(
      Array.from({ length: searchConcurrency }, () => readOne(index)),
    );
    return results[0]!;
  };
  const capture = async () => {
    const digest = createHash("sha256");
    for (let index = 0; index < cases.length; index++) {
      digest.update(canonicalResult(await read(index)));
    }
    return digest.digest("hex");
  };
  const { withPreparedEventRow } = await import("../../src/gateway/session-event-prepared-row.js");
  const { prepareProjectedSessionPresentation } =
    await import("../../src/gateway/session-row-presentation.js");
  const { getSessionRowSelectionMetrics } = await import("../../src/infra/gateway-work-metrics.js");
  const exactCalls = () =>
    getSessionRowSelectionMetrics().selections.reduce(
      (total, value) => total + (value.kind === "exact" ? value.calls : 0),
      0,
    );
  const firstReadStarted = performance.now();
  const firstReadCpuStarted = process.threadCpuUsage();
  const initialGolden = values["list-shape"] === "archive-title" ? undefined : await capture();
  const firstReadCpu = process.threadCpuUsage(firstReadCpuStarted);
  const firstReadMs = performance.now() - firstReadStarted;
  let sequence = 0;
  const durations: number[] = [];
  let listCpuMicros = 0;
  let updateCpuMicros = 0;
  let returnedRows = 0;
  let presentationCpuMicros = 0;
  let presentationSelections = 0;
  let collectorChildren = 0;
  const eventResponses =
    values.mode === "verify" && values["collector-presentation"] ? createHash("sha256") : undefined;
  const bySearch = new Map<
    string,
    {
      calls: number;
      cpuMicros: number;
      maxCpuMicros: number;
      filterCpuMicros: number;
      maxFilterCpuMicros: number;
    }
  >();
  const responses = values.mode === "verify" ? createHash("sha256") : undefined;
  const archiveProjection = projection;
  const archiveSamples: Record<string, unknown>[] = [];
  const countReads = values.mode === "verify" && values["list-shape"] === "archive-title";
  let rowKeys = 0;
  const collectReads = (event: unknown) => {
    if (event && typeof event === "object" && "reads" in event && Array.isArray(event.reads)) {
      rowKeys += event.reads.length;
    }
  };
  const work = channel("openclaw.session.projection");
  const run = async (count: number, measured: boolean) => {
    const started = performance.now();
    for (let index = 0; index < count; index++) {
      if (measured && rpcInterval) {
        await delay(Math.max(0, started + (index + 1) * rpcInterval - performance.now()));
      }
      clock += 1_000;
      let before = process.threadCpuUsage();
      for (let step = 0; step < updatesPerList; step++) {
        update();
      }
      for (let step = 0; step < rowUpdatesPerList; step++) {
        const target = rowTargets[rowUpdates % rowTargets.length]!;
        const scope = {
          agentId: target.agentId,
          storePath: target.storeTarget.storePath,
          sessionKey: target.key,
        };
        const entry = sessionEntries.loadSessionEntry(scope);
        assert(entry);
        const field =
          values["row-update-field"] === "mixed"
            ? rowUpdates % 5 === 0
              ? "updatedAt"
              : "inputTokens"
            : values["row-update-field"];
        sessionEntries.replaceSessionEntrySync(scope, {
          ...entry,
          [field]: field === "updatedAt" ? clock : rowUpdates + 1,
        });
        rowUpdates++;
      }
      if (values["metadata-churn"]) {
        const target = metadataTargets[sequence % metadataTargets.length]!;
        const scope = {
          agentId: target.agentId,
          storePath: target.storeTarget.storePath,
          sessionKey: target.key,
        };
        const entry = sessionEntries.loadSessionEntry(scope);
        assert(entry);
        const kind = sequence % 10;
        sessionEntries.replaceSessionEntrySync(scope, {
          ...entry,
          ...(kind < 7
            ? { updatedAt: clock }
            : kind === 7
              ? { activeWriterRunId: `synthetic-writer-${sequence}` }
              : kind === 8
                ? { inputTokens: sequence }
                : { abortedLastRun: !entry.abortedLastRun }),
        });
        if (sequence % 3 === 0) {
          changes.sessionChanges.emit({
            ...scope,
            scope: "transcript",
            facts: { kind: "unchanged" },
          });
        }
      }
      if (values.reconciliation) {
        sessionEntries.replaceSessionEntrySync(
          { agentId: "main", sessionKey: unrelated.key },
          { ...unrelated.entry!, label: `Synthetic reconciliation ${sequence % 2}` },
        );
        changes.sessionChanges.emit({
          agentId: "main",
          storePath: unrelated.storeTarget.storePath,
          sessionKey: unrelated.key,
          factsInvalidated: true,
        });
      }
      let used = process.threadCpuUsage(before);
      if (measured) {
        updateCpuMicros += used.user + used.system;
      }
      if (values["collector-presentation"]) {
        await withPreparedEventRow(projection, { agentId: "main", key: parent.key }, (prepared) => {
          assert(prepared);
          const calls = exactCalls();
          const presentationBefore = process.threadCpuUsage();
          const row = prepareProjectedSessionPresentation(prepared, viewer, clock).snapshot({
            agentId: "main",
            key: parent.key,
          }).row;
          const presentationUsed = process.threadCpuUsage(presentationBefore);
          assert(
            row?.swarm?.groups[0]?.children?.length,
            "Collector fixture must expose child detail",
          );
          eventResponses?.update(canonicalResult(row));
          if (measured) {
            presentationCpuMicros += presentationUsed.user + presentationUsed.system;
            presentationSelections += exactCalls() - calls;
            collectorChildren += row.swarm.groups[0].children.length;
          }
        });
      }
      const invalidated = measured && values["list-shape"] === "archive-title";
      const processStart = invalidated ? process.cpuUsage() : undefined;
      const invalidateAt = invalidated ? performance.now() : 0;
      if (invalidated) {
        rowKeys = 0;
        changes.sessionChanges.emit({ all: true, scope: "config" });
      }
      before = process.threadCpuUsage();
      const callStarted = performance.now();
      const query = cases[sequence % cases.length]!;
      const result = await read(sequence++);
      const returned = performance.now();
      used = process.threadCpuUsage(before);
      if (processStart) {
        const dirty = archiveProjection.dirtyRowCount;
        const firstKeys = rowKeys;
        const second = await readList({ ...query, offset: result.nextOffset ?? 3 });
        const paged = performance.now();
        const afterPage = archiveProjection.dirtyRowCount;
        const pageKeys = rowKeys - firstKeys;
        do {
          await archiveProjection.ensureMaterialized();
        } while (archiveProjection.needsMaterialization);
        const settled = performance.now();
        const cpu = process.cpuUsage(processStart);
        archiveSamples.push({
          firstMs: returned - callStarted,
          pageMs: paged - returned,
          drainMs: settled - paged,
          totalMs: settled - invalidateAt,
          invalidationMs: callStarted - invalidateAt,
          ...(countReads ? { firstKeys, pageKeys, drainKeys: rowKeys - firstKeys - pageKeys } : {}),
          cpuMs: (cpu.user + cpu.system) / 1000,
          peakKiB: process.resourceUsage().maxRSS,
          peakKiBScope: "process-lifetime",
          dirty,
          afterPage,
          finalDirty: archiveProjection.dirtyRowCount,
          count: result.count,
          total: result.totalCount,
          next: second.count,
          digest: createHash("sha256")
            .update(canonicalResult(result))
            .update(canonicalResult(second))
            .digest("hex"),
          load: loadavg(),
        });
      }
      if (
        values.mode === "verify" &&
        values["running-candidates"] &&
        (sequence - 1) % cases.length === 0
      ) {
        assert(result.ownerSessionCounts);
        assert.equal(
          result.ownerSessionCounts.reduce((total, owner) => total + owner.running, 0),
          new Set(
            active
              .filter((subagentRun) => subagentRun.execution?.status === "running")
              .map((subagentRun) => subagentRun.requesterSessionKey),
          ).size,
        );
      }
      assert.equal(result.count, result.sessions.length);
      assert(typeof result.totalCount === "number");
      assert(result.totalCount >= result.count);
      responses?.update(canonicalResult(result));
      if (measured) {
        durations.push(returned - callStarted);
        listCpuMicros += used.user + used.system;
        returnedRows += result.count;
        if (values["search-workload"]) {
          const sample = bySearch.get(query.search!) ?? {
            calls: 0,
            cpuMicros: 0,
            maxCpuMicros: 0,
            filterCpuMicros: 0,
            maxFilterCpuMicros: 0,
          };
          sample.calls++;
          sample.cpuMicros += used.user + used.system;
          sample.maxCpuMicros = Math.max(sample.maxCpuMicros, used.user + used.system);
          bySearch.set(query.search!, sample);
        }
      }
    }
  };
  await run(warmup, false);
  let partitionEntriesVisited = 0;
  let ownerProjections = 0;
  if (values["count-visits"]) {
    const identities = projection.state.rowContext.identityProjection;
    if (identities) {
      const owner = identities.owner.bind(identities);
      identities.owner = (...args) => {
        ownerProjections++;
        return owner(...args);
      };
    }
    const current = lists.prepareSessionRowSelection(
      projection,
      { archived: "all" },
      { ordered: true, metadataPrepared: true },
    );
    const prepared: typeof current & {
      partitions?: ReturnType<NonNullable<typeof current.readPartitions>>;
    } = current;
    for (const { entries } of prepared.readPartitions?.() ?? prepared.partitions ?? []) {
      const forEach = entries.forEach.bind(entries);
      const mapValues = entries.values.bind(entries);
      entries.forEach = (visit, thisArg) =>
        forEach((value, key, map) => {
          partitionEntriesVisited++;
          visit.call(thisArg, value, key, map);
        });
      entries.values = function* () {
        for (const value of mapValues()) {
          partitionEntriesVisited++;
          yield value;
        }
        return undefined;
      };
    }
  }
  global.gc();
  await nextTurn();
  const heapBefore = process.memoryUsage().heapUsed;
  const heapSpacesBefore = getHeapSpaceStatistics();
  inspector.connect();
  connected = true;
  if (values.mode === "allocation") {
    await inspector.post("HeapProfiler.startSampling", {
      samplingInterval: 32768,
      includeObjectsCollectedByMajorGC: !values["retained-profile"],
      includeObjectsCollectedByMinorGC: !values["retained-profile"],
    });
  } else if (values["cpu-profile"]) {
    await inspector.post("Profiler.enable");
    await inspector.post("Profiler.setSamplingInterval", { interval: 100 });
    await inspector.post("Profiler.start");
  }
  const started = performance.now();
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 1 });
  eventLoopDelay.enable();
  const collections: Array<{ startTime: number; duration: number }> = [];
  const observer = new PerformanceObserver((list) => collections.push(...list.getEntries()));
  observer.observe({ entryTypes: ["gc"] });
  const beforeSelections = workMetrics.getSessionRowSelectionMetrics();
  const materializedBefore = projection.materializedCount;
  const measuredSearchStart = searchPhases.length;
  const workersBefore = structuredClone(workerPhases);
  const processBefore = process.cpuUsage();
  const before = process.threadCpuUsage();
  const allocatedBefore = getHeapStatistics().total_allocated_bytes;
  const pathCalls: Record<string, number> = {};
  const restore = new DisposableStack();
  function countCalls<T>(owner: T, key: keyof T, name: string) {
    const original = owner[key];
    if (typeof original !== "function") {
      throw new TypeError(name);
    }
    pathCalls[name] = 0;
    owner[key] = new Proxy(original, {
      apply(target, receiver, args) {
        pathCalls[name] = (pathCalls[name] ?? 0) + 1;
        return Reflect.apply(target, receiver, args);
      },
    });
    restore.defer(() => {
      owner[key] = original;
    });
  }
  try {
    if (values["count-path-calls"]) {
      restore.defer(syncBuiltinESMExports);
      for (const key of ["join", "resolve", "dirname", "normalize", "basename"] as const) {
        countCalls(path, key, `path.${key}`);
      }
      for (const key of [
        "existsSync",
        "statSync",
        "lstatSync",
        "realpathSync",
        "readFileSync",
        "accessSync",
        "openSync",
        "readdirSync",
      ] as const) {
        countCalls(fs, key, `fs.${key}`);
      }
      for (const key of [
        "stat",
        "lstat",
        "realpath",
        "readFile",
        "access",
        "open",
        "readdir",
      ] as const) {
        countCalls(fs.promises, key, `fs.promises.${key}`);
      }
      syncBuiltinESMExports();
    }
    if (countReads) {
      work.subscribe(collectReads);
      restore.defer(() => work.unsubscribe(collectReads));
    }
    await run(iterations, true);
  } finally {
    restore.dispose();
  }
  const processUsed = process.cpuUsage(processBefore);
  const measuredSearchPhases = searchPhases.slice(measuredSearchStart);
  const measuredWorkerPhases = Object.fromEntries(
    Object.entries(workerPhases).map(([key, metric]) => [
      key,
      {
        count: metric.count - (workersBefore[key]?.count ?? 0),
        queueMs: metric.queueMs - (workersBefore[key]?.queueMs ?? 0),
        durationMs: metric.durationMs - (workersBefore[key]?.durationMs ?? 0),
      },
    ]),
  );
  const measuredOwnerProjections = ownerProjections;
  const used = process.threadCpuUsage(before);
  const allocatedDelta = getHeapStatistics().total_allocated_bytes - allocatedBefore;
  const elapsedMs = performance.now() - started;
  await nextTurn();
  eventLoopDelay.disable();
  await nextTurn();
  observer.disconnect();
  const measuredGc = collections.filter(
    (entry) => entry.startTime >= started && entry.startTime < started + elapsedMs,
  );
  const afterSelections = workMetrics.getSessionRowSelectionMetrics();
  if (values["retained-profile"]) {
    global.gc();
  }
  const allocation =
    values.mode === "allocation"
      ? (await inspector.post("HeapProfiler.stopSampling")).profile
      : undefined;
  const cpu = values["cpu-profile"] ? (await inspector.post("Profiler.stop")).profile : undefined;
  const materializedRows = projection.materializedCount - materializedBefore;
  global.gc();
  const retainedHeapBytes = process.memoryUsage().heapUsed;
  const retainedSpaceBytes = Object.fromEntries(
    getHeapSpaceStatistics().map((space, index) => [
      space.space_name,
      space.space_used_size - (heapSpacesBefore[index]?.space_used_size ?? 0),
    ]),
  );
  if (values["search-workload"]) {
    for (let index = sequence - iterations; index < sequence; index++) {
      const query = cases[index % cases.length]!;
      const sample = bySearch.get(query.search!)!;
      const prepared = lists.prepareSessionRowSelection(projection, query, {
        now: clock,
        metadataPrepared: true,
      });
      const filterBefore = process.threadCpuUsage();
      filterSessionEntries({ ...prepared, identityNames: searchIdentities?.names });
      const filterUsed = process.threadCpuUsage(filterBefore);
      sample.filterCpuMicros += filterUsed.user + filterUsed.system;
      sample.maxFilterCpuMicros = Math.max(
        sample.maxFilterCpuMicros,
        filterUsed.user + filterUsed.system,
      );
    }
  }
  if (allocation) {
    writeFileSync(path.join(root, "allocation.heapprofile"), JSON.stringify(allocation));
  }
  if (cpu) {
    writeFileSync(path.join(root, "cpu.cpuprofile"), JSON.stringify(cpu));
  }
  const discoveryPages = [];
  if (values["search-discovery"]) {
    for (const offset of [0, 3600, 7200, 12800]) {
      const diagnostics: SessionListDiagnostics = {
        startSyncCpu: () => undefined,
        finishSyncCpu: () => {},
        mark: () => {},
        projection: {
          prepareSyncMs: 0,
          rowSyncMs: 0,
          yieldWaitMs: 0,
          yieldCount: 0,
          selectedRowCount: 0,
          dirtyRowCount: 0,
          materializedRowCount: 0,
          reusedRowCount: 0,
        },
      };
      const pageStarted = performance.now();
      await lists.listProjectedSessions({
        projection,
        opts: {
          source: "sessions-search",
          rowMode: "dashboard",
          limit: 200,
          offset,
          archived: "all",
          includeGlobal: true,
          includeUnknown: false,
        },
        diagnostics,
      });
      discoveryPages.push({
        offset,
        wallMs: performance.now() - pageStarted,
        ...diagnostics.projection,
      });
    }
  }
  const golden = {
    ...(initialGolden === undefined ? {} : { initial: initialGolden }),
    final: await capture(),
    ...(responses ? { responses: responses.digest("hex") } : {}),
    ...(eventResponses ? { collectorRows: eventResponses.digest("hex") } : {}),
  };
  if (values.golden) {
    assert.deepEqual(golden, JSON.parse(readFileSync(values.golden, "utf8")));
  }
  writeFileSync(path.join(root, "golden.json"), JSON.stringify(golden, null, 2));
  const bytes = allocation ? sampledBytes(allocation) : undefined;
  const leafBytes = new Map<string, number>();
  const rankLeaves = (node: HeapProfiler.SamplingHeapProfileNode) => {
    const { functionName, url, lineNumber, columnNumber } = node.callFrame;
    const frame = `${functionName || "(anonymous)"} ${url}:${lineNumber + 1}:${columnNumber + 1}`;
    leafBytes.set(frame, (leafBytes.get(frame) ?? 0) + node.selfSize);
    for (const child of node.children) {
      rankLeaves(child);
    }
  };
  if (allocation) {
    rankLeaves(allocation.head);
  }
  const partitionTotals = (metrics: typeof beforeSelections) =>
    metrics.partitions.reduce(
      (total, part) => ({ hits: total.hits + part.hits, misses: total.misses + part.misses }),
      { hits: 0, misses: 0 },
    );
  const firstPartitions = partitionTotals(beforeSelections);
  const lastPartitions = partitionTotals(afterSelections);
  const candidateSelections = (snapshot: typeof beforeSelections) =>
    snapshot.selections.reduce(
      (total, metric) => total + (metric.kind === "running-candidate" ? metric.calls : 0),
      0,
    );
  const runningCandidateSelections =
    candidateSelections(afterSelections) - candidateSelections(beforeSelections);
  const sampled = cpu ? sampledCpu(cpu) : undefined;
  durations.sort((a, b) => a - b);
  const result = {
    mode: values.mode,
    archiveSamples,
    searchQuery: values["list-shape"] === "archive-title" ? archiveQuery : values["search-query"],
    searchConcurrency,
    searchPhases,
    measuredSearchPhases,
    measuredWorkerPhases,
    processCpuMs: (processUsed.user + processUsed.system) / 1000,
    workerPhases,
    presentationSourceHash,
    filterSourceHash,
    discoverySourceHash,
    listShape: values["list-shape"],
    listToolDigest,
    maxEventLoopDelayMs: eventLoopDelay.max / 1_000_000,
    retainedBytesPerCall: (retainedHeapBytes - heapBefore) / (iterations * searchConcurrency),
    retainedSpaceBytes,
    ...(Number.isFinite(allocatedDelta)
      ? { mainThreadAllocatedBytesPerCall: allocatedDelta / (iterations * searchConcurrency) }
      : {}),
    mainThreadCpuMsPerCall: listCpuMicros / 1000 / iterations / searchConcurrency,
    identifiedViewer: values["identified-viewer"],
    plainResult: values["plain-result"],
    gcCount: measuredGc.length,
    gcMs: measuredGc.reduce((sum, entry) => sum + entry.duration, 0),
    materializedRows,
    materializedRowsPerList: materializedRows / iterations,
    retainedHeapBytes,
    allocationLeaves: Array.from(leafBytes)
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, 30),
    runningCandidateWorkload: values["running-candidates"],
    cpuProfile: values["cpu-profile"],
    reconciliation: values.reconciliation,
    metadataChurn: values["metadata-churn"],
    archivedSessions,
    archivePopulation,
    rowUpdatesPerList,
    rowUpdatePopulation: values["row-update-population"],
    rowUpdateField: values["row-update-field"],
    partitionRevisions: afterSelections.partitionRevisions.map(
      ({ reason, changes: revisionChanges }) => ({
        reason,
        changes:
          revisionChanges -
          (beforeSelections.partitionRevisions.find((item) => item.reason === reason)?.changes ??
            0),
      }),
    ),
    partitionEntriesVisited: values["count-visits"] ? partitionEntriesVisited : undefined,
    ownerProjections: values["count-visits"] ? measuredOwnerProjections : undefined,
    partitions: {
      hits: lastPartitions.hits - firstPartitions.hits,
      misses: lastPartitions.misses - firstPartitions.misses,
    },
    sortWorkload: values["sort-workload"],
    collectorPresentation: values["collector-presentation"],
    presentationCpuMsPerCall: presentationCpuMicros / 1000 / iterations,
    presentationSelectionsPerCall: presentationSelections / iterations,
    collectorChildrenPerCall: collectorChildren / iterations,
    sessions,
    acpRows: values["acp-rows"],
    sourceRef: values["source-ref"] ?? "working-tree",
    ...(initialGolden === undefined
      ? {}
      : { firstReadMs, firstReadCpuMs: (firstReadCpu.user + firstReadCpu.system) / 1000 }),
    latencyMs: {
      median: durations[Math.floor(durations.length * 0.5)],
      p95: durations[Math.floor(durations.length * 0.95)],
      max: durations.at(-1),
    },
    agents: Object.keys(cfg.agents?.entries ?? {}).length,
    iterations,
    pathCallsPerList:
      values["count-path-calls"] &&
      Object.fromEntries(
        Object.entries(pathCalls).map(([name, count]) => [name, count / iterations]),
      ),
    warmup,
    updatesPerList,
    runningCandidateSelections,
    runningCandidateSelectionsPerList: runningCandidateSelections / iterations,
    returnedRows,
    discovery,
    discoveryPages,
    activeRuns,
    elapsedMs,
    threadCpuMs: (used.user + used.system) / 1000,
    listCpuMsPerCall: listCpuMicros / 1000 / iterations,
    updateCpuMsPerCall: updateCpuMicros / 1000 / iterations,
    allocatedBytes: bytes,
    allocatedBytesPerList:
      bytes &&
      Object.fromEntries(Object.entries(bytes).map(([key, value]) => [key, value / iterations])),
    targetSelfCpuMicros: sampled?.selfMicros,
    targetInclusiveCpuMicros: sampled?.inclusiveMicros,
    bySearch: Object.fromEntries(bySearch),
    golden,
    cases,
    host: { node: process.version, load: loadavg() },
    scope: values["search-discovery"]
      ? `sessions_search discovery through the embedded Gateway projection owner; transcript FTS ${values["search-fts"] ? "included" : "excluded"}. Main-thread CPU and sampled JS allocation per sweep; no transport/model claim.`
      : "Owner-level lists with registry churn; sort-workload uses an identified synthetic operator, limit 200, owner-first, involvement, and recency queries. No transport/model claim. Reconciliation is an explicit incomplete-postimage scenario. Heap family samples overlap and exclude native backing stores.",
  };
  stopWorkerMetrics();
  releaseEmbedded?.();
  writeFileSync(path.join(root, "result.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  Date.now = realNow;
  if (connected) {
    inspector.disconnect();
  }
  projection?.dispose();
  releaseForeground();
  for (const [runId, claim] of claims) {
    registry.releaseAgentRunContext(runId, claim);
  }
  for (const entry of active) {
    memory.subagentRuns.delete(entry.runId);
  }
  config.clearRuntimeConfigSnapshot();
  try {
    await agentDb.closeOpenClawAgentDatabasesAsync();
    await stateDb.closeOpenClawStateDatabaseAsync();
  } finally {
    stateOwner?.release();
  }
}
