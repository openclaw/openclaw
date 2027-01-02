/// <reference lib="es2024.object" />

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { HeapProfiler } from "node:inspector";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { performance, PerformanceObserver, type PerformanceEntry } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import type { ModelCatalogEntry } from "../../src/agents/model-catalog.types.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type { GatewayClient } from "../../src/gateway/server-methods/types.js";
import type { SessionListFilterParams } from "../../src/gateway/session-list-filters.js";
import { createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";
import { generateTeamShapeStressFixture } from "./team-shape-stress-fixture.ts";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    sessions: { type: "string", default: "2000" },
    iterations: { type: "string", default: "350" },
    warmup: { type: "string", default: "4" },
    mode: { type: "string", default: "timing" },
    golden: { type: "string" },
    "reuse-fixture": { type: "boolean", default: false },
    "base-filter": { type: "string" },
    "candidate-filter": { type: "string" },
    "base-list": { type: "string" },
    "candidate-list": { type: "string" },
    "base-model-facts": { type: "string" },
    "candidate-model-facts": { type: "string" },
    pairs: { type: "string", default: "5" },
    "selection-workload": { type: "boolean", default: false },
    "goal-workload": { type: "boolean", default: false },
    "runtime-workload": { type: "boolean", default: false },
    "qualified-models": { type: "boolean", default: false },
    "scan-workload": { type: "boolean", default: false },
    "tool-workload": { type: "boolean", default: false },
    query: { type: "string", multiple: true },
  },
});
assert(values["state-dir"], "--state-dir must name a new synthetic directory");
assert(values.mode === "timing" || values.mode === "allocation");
assert(
  !values["candidate-filter"] || values["base-filter"],
  "--candidate-filter requires --base-filter",
);
assert(!values["candidate-list"] || values["base-list"], "--candidate-list requires --base-list");
assert(
  !values["candidate-model-facts"] || values["base-model-facts"],
  "--candidate-model-facts requires --base-model-facts",
);
assert(
  !values["base-list"] || values["selection-workload"],
  "--base-list requires --selection-workload",
);
assert(global.gc, "Run with --expose-gc");
const integer = (name: "sessions" | "iterations" | "warmup" | "pairs", min = 1) =>
  parseStrictIntegerOption({ raw: values[name], label: `--${name}`, min, fallback: min });
const sessions = integer("sessions", 100);
const iterations = integer("iterations");
const warmup = integer("warmup");
const pairs =
  values["base-filter"] || values["base-list"] || values["base-model-facts"] ? integer("pairs") : 1;
assert(iterations >= pairs && iterations % pairs === 0, "iterations must divide into pairs");
const root = path.resolve(values["state-dir"]);
const anchor = Date.UTC(2026, 9, 25);
const sourceSha256 = createHash("sha256")
  .update(
    readFileSync(
      values["candidate-list"] ??
        values["candidate-filter"] ??
        values["candidate-model-facts"] ??
        new URL(
          values["base-list"]
            ? "../../src/gateway/session-utils-list.ts"
            : values["base-model-facts"] && !values["base-filter"]
              ? "../../src/gateway/session-row-model-facts.ts"
              : "../../src/gateway/session-list-filters.ts",
          import.meta.url,
        ),
    ),
  )
  .digest("hex");
if (values["reuse-fixture"]) {
  const previous = JSON.parse(readFileSync(path.join(root, "result.json"), "utf8"));
  assert.equal(previous.sessions, sessions, "reuse requires the same fixture size");
  assert.equal(
    previous.qualifiedModels ?? false,
    values["qualified-models"],
    "reuse requires the same model workload",
  );
  assert(
    previous.shape?.rows >= sessions && previous.golden,
    "reuse requires a completed search fixture",
  );
}
const fixture = values["reuse-fixture"]
  ? {
      env: {
        ...createGatewayBenchEnv(path.join(root, "home"), path.join(root, "openclaw.json"), {
          startupTrace: false,
        }),
        OPENCLAW_STATE_DIR: root,
        TMPDIR: path.join(root, "tmp"),
        TMP: path.join(root, "tmp"),
        TEMP: path.join(root, "tmp"),
        USERPROFILE: path.join(root, "home"),
        OPENCLAW_PROFILE: "team-shape-40985",
        OPENCLAW_SKIP_CHANNELS: "1",
      },
    }
  : await generateTeamShapeStressFixture({
      stateDir: root,
      port: 40985,
      seed: 224,
      now: anchor,
      sessions,
      transcriptMiB: 0,
    });
process.env = { ...fixture.env };
const cfg: OpenClawConfig = JSON.parse(readFileSync(process.env.OPENCLAW_CONFIG_PATH!, "utf8"));
assert(cfg.agents?.entries?.main);
if (!values["reuse-fixture"]) {
  cfg.agents.entries.main.identity = { name: "Synthetic Explorer" };
  cfg.agents.entries.main.model = "openai/gpt-4.1";
  if (values["runtime-workload"]) {
    cfg.agents.defaults = { ...cfg.agents.defaults, model: "openai/gpt-4.1" };
  }
}
if (values["qualified-models"]) {
  const providers = ["openai", "anthropic", "google", "openrouter"];
  const agents = Object.values(cfg.agents.entries);
  const names = Array.from(
    { length: 256 },
    (_, index) => `${providers[index % providers.length]}/synthetic-${index}`,
  );
  const models = Object.fromEntries(names.map((name) => [name, {}]));
  assert.equal(agents.length, providers.length);
  if (values["reuse-fixture"]) {
    assert.deepEqual(
      cfg.agents.defaults?.models,
      models,
      "reuse requires the qualified model catalog",
    );
    assert.deepEqual(
      agents.map((agent) => agent.model),
      names.slice(0, providers.length),
      "reuse requires the same agent models",
    );
  } else {
    for (const [index, agent] of agents.entries()) {
      agent.model = names[index]!;
    }
    cfg.agents.defaults = { ...cfg.agents.defaults, models };
  }
}
if (!values["reuse-fixture"]) {
  writeFileSync(process.env.OPENCLAW_CONFIG_PATH!, JSON.stringify(cfg));
}
const [
  config,
  agentDb,
  stateDb,
  entryStore,
  memory,
  persistence,
  projections,
  lists,
  roster,
  foreground,
  plugins,
  pluginRegistry,
  registry,
  publications,
  activeRuns,
  presentations,
] = await Promise.all([
  import("../../src/config/runtime-snapshot.js"),
  import("../../src/state/openclaw-agent-db.js"),
  import("../../src/state/openclaw-state-db.js"),
  import("../../src/config/sessions/session-accessor.sqlite-entry-store.js"),
  import("../../src/agents/subagents/registry/subagent-registry-memory.js"),
  import("../../src/agents/subagents/registry/subagent-registry-persistence.js"),
  import("../../src/gateway/session-row-projection.js"),
  import("../../src/gateway/session-utils-list.js"),
  import("../../src/agents/agent-scope-config.js"),
  import("../../src/gateway/session-projection-work.js"),
  import("../../src/plugins/runtime.js"),
  import("../../src/plugins/registry-empty.js"),
  import("../../src/infra/agent-run-registry.js"),
  import("../../src/agents/subagents/registry/subagent-registry-publication.js"),
  import("../../src/gateway/server-methods/session-active-runs.js"),
  import("../../src/gateway/session-row-presentation.js"),
]);
config.setRuntimeConfigSnapshot(cfg);
plugins.setActivePluginRegistry(pluginRegistry.createEmptyPluginRegistry());
const releaseForeground = foreground.retainSessionListForegroundWork();
const realNow = Date.now;
Date.now = () => anchor;
let projection: Awaited<ReturnType<typeof projections.createSessionRowProjection>> | undefined;
const inspector = new Session();
let connected = false;
const claims = new Map<string, string>();

const catalog: ModelCatalogEntry[] = [
  { provider: "openai", id: "gpt-4.1", name: "GPT-4.1", contextWindow: 128000, input: ["text"] },
  {
    provider: "anthropic",
    id: "claude-sonnet-4",
    name: "Claude Sonnet 4",
    contextWindow: 200000,
    input: ["text"],
    reasoning: true,
  },
];
const thinkingLevels = [undefined, "off", "low", "high"];
const queries = [
  undefined,
  "investigation 123",
  "Explorer",
  "gpt-4.1",
  "running",
  "idle",
  "zz-no-match",
  ...(values["runtime-workload"] ? ["openclaw", "codex"] : []),
  ...(values["goal-workload"] ? ["goal paused", "日本語 🦞 mixed"] : []),
];
const profileId = "team-shape-profile-0";
const typingQuery = "project 2";
const typingPrefixes = Array.from({ length: typingQuery.length }, (_, index) =>
  typingQuery.slice(0, index + 1),
).filter((prefix) => !prefix.endsWith(" "));
const scanQueries: Array<{ name: string; opts: SessionsListParams }> = [
  {
    name: "small-page-key-miss",
    opts: {
      search: "agent:main:dashboard:synthetic-key-miss",
      rowMode: undefined,
      archived: "all",
      excludeSubagents: true,
      limit: 3,
    },
  },
  { name: "typing", opts: { search: typingQuery } },
  { name: "title-words", opts: { search: "review multi stage" } },
  {
    name: "title-only",
    opts: { search: "review multi stage", searchTitlesOnly: true, archived: true },
  },
  {
    name: "title-only-miss",
    opts: { search: "zz-no-match", searchTitlesOnly: true, archived: true },
  },
  { name: "literal-model", opts: { search: "openai/gpt-4.1" } },
  {
    name: "scoped-facets",
    opts: {
      search: "worktree",
      agentId: "main",
      includePeople: true,
      includeOwnerSessionCounts: true,
    },
  },
  {
    name: "person-archive",
    opts: {
      search: "worktree",
      involvingProfileId: profileId,
      archived: true,
      includePeople: true,
      includeOwnerSessionCounts: true,
      offset: 10,
    },
  },
  { name: "empty", opts: { search: "" } },
  { name: "whitespace", opts: { search: " \t\n\u00a0" } },
  { name: "punctuation", opts: { search: "—" } },
];
const selectionQueries: Array<{ name: string; opts: SessionsListParams }> = [
  { name: "roster", opts: {} },
  { name: "roots", opts: { excludeSubagents: true, excludeCron: true, excludeSystem: true } },
  { name: "archived", opts: { archived: true, excludeSubagents: true } },
  { name: "recent", opts: { activeMinutes: 7 * 24 * 60 } },
  { name: "personal", opts: { involvingMe: true } },
  { name: "created", opts: { profileRelation: { relationship: "created", profileId } } },
  { name: "related", opts: { profileRelation: { relationship: "involving", profileId } } },
];
const viewers: GatewayClient[] = [0, 1, 2].map((index) => {
  const id = `team-shape-profile-${index}`;
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: { id: "openclaw-control-ui", version: "bench", platform: "bench", mode: "webchat" },
      role: "operator",
      scopes: ["operator.read", "operator.write", ...(index === 2 ? ["operator.admin"] : [])],
    },
    authenticatedUserProfile: {
      profileId: id,
      displayName: null,
      hasAvatar: false,
      updatedAt: anchor,
    },
    preparedSessionProfile: { profileId: id, aliases: new Set([id]), role: null },
  };
});
const digest = (value: unknown) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_key, item: unknown) =>
        typeof item === "string" ? item.replaceAll(root, "<synthetic-state>") : item,
      ),
    )
    .digest("hex");
const allocationBytes = (node: HeapProfiler.SamplingHeapProfileNode): number =>
  node.selfSize + node.children.reduce((sum, child) => sum + allocationBytes(child), 0);

try {
  if (!values["reuse-fixture"]) {
    const database = agentDb.openOpenClawAgentDatabase({ agentId: "main" });
    const entries = Object.entries(entryStore.readSessionEntryStore(database));
    for (let offset = 0; offset < entries.length; offset += 100) {
      agentDb.runOpenClawAgentWriteTransaction(
        (owner) => {
          for (const [index, [key, previous]] of entries.slice(offset, offset + 100).entries()) {
            const ordinal = offset + index;
            const model = catalog[ordinal % 5 === 0 ? 1 : 0]!;
            entryStore.writeSessionEntry(owner, key, {
              ...previous,
              label: `${previous.label}: trace ownership, reconcile worker observations, and verify the session selection boundary for project ${ordinal % 4}`,
              displayName: `${previous.displayName} — Review multi-stage worktree investigation and follow-up results ${"with reproducible evidence and shared context; ".repeat(3)}`,
              category: `worktree-project-${ordinal % 4}`,
              ...(key.includes(":discord:")
                ? {
                    subject: `Synthetic engineering discussion ${ordinal}`,
                    groupChannel: `project-${ordinal % 4}`,
                    space: "synthetic-team",
                  }
                : {}),
              providerOverride: model.provider,
              modelOverride: model.id,
              ...(values["runtime-workload"]
                ? { thinkingLevel: thinkingLevels[ordinal % thinkingLevels.length] }
                : {}),
              ...(values["goal-workload"] && ordinal % 3 === 0
                ? {
                    goal: {
                      schemaVersion: 1 as const,
                      id: `goal-${ordinal}`,
                      objective: "Investigate 日本語 🦞 MiXeD worktree results",
                      status: "paused" as const,
                      createdAt: anchor,
                      updatedAt: anchor,
                      tokenStart: 0,
                      tokensUsed: 1200,
                      continuationTurns: 0,
                      lastStatusNote: "Waiting for review",
                    },
                  }
                : {}),
            });
          }
        },
        { agentId: "main" },
      );
      await nextTurn();
    }
    if (values["runtime-workload"]) {
      for (const agentId of Object.keys(cfg.agents.entries).filter((id) => id !== "main")) {
        agentDb.runOpenClawAgentWriteTransaction(
          (owner) => {
            for (let ordinal = 0; ordinal < 512; ordinal++) {
              const id = `synthetic-lane-${ordinal}`;
              const model = catalog[ordinal % catalog.length]!;
              entryStore.writeSessionEntry(owner, `agent:${agentId}:${id}`, {
                sessionId: `${agentId}-${id}`,
                updatedAt: anchor - ordinal * 60_000,
                archivedAt: ordinal % 4 ? anchor - 1 : undefined,
                providerOverride: model.provider,
                modelOverride: model.id,
                thinkingLevel: thinkingLevels[ordinal % thinkingLevels.length],
              });
            }
          },
          { agentId },
        );
      }
    }
  }
  await persistence.restoreSubagentRunsFromDisk({ runs: memory.subagentRuns });
  const liveRuns = [...memory.subagentRuns.values()].slice(0, 12);
  for (const [index, run] of liveRuns.entries()) {
    memory.subagentRuns.set(run.runId, {
      ...run,
      model: index % 2 ? "openai/gpt-4.1" : "anthropic/claude-sonnet-4",
      execution: { status: "running", startedAt: anchor - 30_000 },
      cleanupCompletedAt: undefined,
    });
    assert(run.childAgentId && run.childSessionIdentity?.sessionId);
    const claim = registry.claimAgentRunContext(
      run.runId,
      {
        agentId: run.childAgentId,
        sessionKey: run.childSessionKey,
        sessionId: run.childSessionIdentity.sessionId,
        lifecycleStartedAt: anchor - 30_000,
        projectSessionActive: true,
        isControlUiVisible: true,
      },
      { trackOwner: true, ownsContext: true },
    );
    assert(claim);
    claims.set(run.runId, claim);
  }
  publications.publishSubagentRunChanges(
    liveRuns.map((run) => run.childSessionKey),
    liveRuns.map((run) => run.runId),
  );
  projection = await projections.createSessionRowProjection({ cfg, modelCatalog: catalog });
  await projection.ensureMaterialized();
  await projection.prepareSelection({ metadataOnly: false, includeCatalog: true });
  const identities = await lists.prepareSessionSearchIdentityNames(projection, {});
  const shapeRows = projection.selectEntries({ sortBy: null });
  const shape = {
    rows: shapeRows.length,
    agents: new Set(shapeRows.map((row) => row.agentId)).size,
    archived: shapeRows.filter((row) => row.entry?.archivedAt !== undefined).length,
    parented: shapeRows.filter((row) => row.entry?.parentSessionKey).length,
    worktrees: shapeRows.filter((row) => row.entry?.worktree).length,
    groups: shapeRows.filter((row) => row.key.includes(":discord:")).length,
    goals: shapeRows.filter((row) => row.entry?.goal).length,
    retainedRuns: memory.subagentRuns.size,
    liveRuns: liveRuns.length,
    materialized: projection.materializedCount,
  };
  assert(shape.rows >= sessions && shape.parented > 100 && shape.archived > 100);
  assert(shape.worktrees > 100 && shape.retainedRuns > 100 && shape.groups > 0);
  if (values["tool-workload"]) {
    const { sessionToolListPages } = await import("../../src/shared/session-tool-list-page.js");
    const samples = { sessionKey: [], unchanged: [], subagentUpdate: [] } as Record<
      "sessionKey" | "unchanged" | "subagentUpdate",
      number[]
    >;
    const rounds = Array.from({ length: warmup + iterations }, (_, round) => round - warmup);
    for (const [name, index] of [
      ...rounds.map((round) => ["sessionKey", round] as const),
      ...rounds.flatMap(
        (round) =>
          [
            ["unchanged", round],
            ["subagentUpdate", round],
          ] as const,
      ),
    ]) {
      if (name === "subagentUpdate") {
        const run = memory.subagentRuns.get(liveRuns[Math.abs(index) % liveRuns.length]!.runId)!;
        memory.subagentRuns.set(run.runId, {
          ...run,
          execution: { status: "running", startedAt: anchor - 60_000 - index },
        });
        publications.publishSubagentRunChanges([run.childSessionKey], [run.runId]);
      }
      await nextTurn();
      const opts: SessionsListParams = {
        search:
          name === "sessionKey"
            ? `agent:main:dashboard:unmatched-${index}`
            : `unmatched ${name} phrase ${index}`,
        limit: 5,
        archived: false,
        activeOnly: false,
        excludeSubagents: false,
        includeGlobal: true,
        includeUnknown: true,
      };
      sessionToolListPages.add(opts);
      const before = process.threadCpuUsage();
      const page = await lists.listProjectedSessions({ projection, client: viewers[0], opts });
      const used = process.threadCpuUsage(before);
      assert.equal(page.sessions.length, 0);
      if (index >= 0) {
        samples[name].push((used.user + used.system) / 1000);
      }
    }
    const report = Object.fromEntries(
      Object.entries(samples).map(([name, cpuMs]) => {
        const sorted = cpuMs.toSorted((left, right) => left - right);
        const at = (quantile: number) => sorted[Math.ceil(sorted.length * quantile) - 1];
        return [name, { samples: sorted.length, cpuP50Ms: at(0.5), cpuP95Ms: at(0.95) }];
      }),
    );
    console.log(
      JSON.stringify({
        toolSearch: { query: "unique miss", ...report },
        shape,
        hostLoad: loadavg(),
      }),
    );
  }
  const results = [];
  const golden: Record<string, string> = {};
  const responseRequests = new Map<string, Parameters<typeof lists.listProjectedSessions>[0]>();
  const currentFilters: typeof import("../../src/gateway/session-list-filters.js") = await import(
    values["candidate-filter"]
      ? pathToFileURL(path.resolve(values["candidate-filter"])).href
      : "../../src/gateway/session-list-filters.js"
  );
  const baseFilters: typeof currentFilters | undefined = values["base-filter"]
    ? await import(pathToFileURL(path.resolve(values["base-filter"])).href)
    : undefined;
  const candidateLists: typeof lists = values["candidate-list"]
    ? await import(pathToFileURL(path.resolve(values["candidate-list"])).href)
    : lists;
  const baseLists: typeof lists | undefined = values["base-list"]
    ? await import(pathToFileURL(path.resolve(values["base-list"])).href)
    : undefined;
  const currentModelFacts: typeof import("../../src/gateway/session-row-model-facts.js") =
    await import(
      values["candidate-model-facts"]
        ? pathToFileURL(path.resolve(values["candidate-model-facts"])).href
        : "../../src/gateway/session-row-model-facts.js"
    );
  type ModelSearchInputs = Parameters<typeof currentModelFacts.prepareSessionRowModelSearch>[0];
  type ModelSearchOwner = {
    prepareSessionRowModelSearch?: (params: ModelSearchInputs) => (search: string) => boolean;
    mayMatchSessionRowModelSearch?: (params: ModelSearchInputs, search: string) => boolean;
  };
  const baseModelFacts: ModelSearchOwner | undefined = values["base-model-facts"]
    ? await import(pathToFileURL(path.resolve(values["base-model-facts"])).href)
    : undefined;
  inspector.connect();
  connected = true;
  const workloads: Array<{ name: string; opts: SessionsListParams; client?: GatewayClient }> =
    values["selection-workload"]
      ? selectionQueries.flatMap(({ name, opts }) =>
          viewers.map((client, index) => ({
            name: `${name}:viewer-${index}`,
            opts,
            client,
          })),
        )
      : [
          ...queries.map((search) => ({ name: search ?? "<no-search>", opts: { search } })),
          ...(values["scan-workload"] ? scanQueries : []),
        ];
  const selectedWorkloads = workloads.filter(
    (workload) => !values.query || values.query.includes(workload.name),
  );
  assert(selectedWorkloads.length > 0, `Unknown workload: ${values.query?.join(", ") ?? ""}`);
  for (const workload of selectedWorkloads) {
    const { name, client } = workload;
    const search = workload.opts.search;
    const opts: SessionsListParams = {
      source: search === undefined ? "agent-roster" : "sessions-page",
      rowMode: search === undefined ? "sidebar" : "compact",
      archived: "all",
      limit: 50,
      excludeDock: true,
      ...workload.opts,
    };
    if (baseLists) {
      responseRequests.set(name, { projection, opts, client });
    }
    const requests =
      name === "typing"
        ? typingPrefixes.map((prefix) => Object.assign({}, opts, { search: prefix }))
        : [opts];
    const prepare = (listOwner = lists, request = opts): SessionListFilterParams => {
      const current = projection!;
      if (values["selection-workload"]) {
        return listOwner.prepareProjectedSessionList({
          projection: current,
          opts: request,
          client,
          now: anchor,
          metadataPrepared: true,
        }).filters;
      }
      const projectRun = activeRuns.createVisibleActiveSessionRunProjector(
        current.state.rowContext.projectedAgentRuns,
        undefined,
        undefined,
        current.physicalPaths,
      );
      const presentation = presentations
        .prepareSessionRowPublication(current, anchor)(undefined, projectRun)
        .getPresentation();
      const prepared = lists.prepareSessionRowSelection(current, request, {
        now: anchor,
        rowContext: presentation.rowContext,
        metadataPrepared: true,
        ordered: true,
      });
      return {
        ...prepared,
        identityNames: identities.names,
        entriesSorted: true,
        projectActiveRun: (key: string) => presentation.active(prepared.getTarget(key)!)!,
      };
    };
    const window = { offset: 0, limit: 50, ownerLimit: 0 };
    const createArm = (
      armName: string,
      listOwner: typeof lists,
      filterOwner: typeof currentFilters,
      modelOwner: ModelSearchOwner,
    ) => ({
      name: armName,
      prepare: (request = opts) => {
        const prepared = prepare(listOwner, request);
        if (baseModelFacts) {
          const { cfg: modelConfig, modelCatalog, rowContext } = projection!.state;
          prepared.modelSearchMayMatch = (query) => {
            const inputs = { cfg: modelConfig, modelCatalog, rowContext, rows: shapeRows };
            if (modelOwner.prepareSessionRowModelSearch) {
              return modelOwner.prepareSessionRowModelSearch(inputs)(query);
            }
            assert(modelOwner.mayMatchSessionRowModelSearch);
            return modelOwner.mayMatchSessionRowModelSearch(inputs, query);
          };
        }
        return prepared;
      },
      select: (params: ReturnType<typeof prepare>) =>
        filterOwner.filterSessionEntries(params, window),
    });
    const arms =
      baseFilters || baseLists || baseModelFacts
        ? [
            createArm(
              "base",
              baseLists ?? lists,
              baseFilters ?? currentFilters,
              baseModelFacts ?? currentModelFacts,
            ),
            createArm("candidate", candidateLists, currentFilters, currentModelFacts),
          ]
        : [
            {
              name: "selection",
              prepare: (request = opts) => prepare(lists, request),
              select: lists.selectSessionEntries,
            },
          ];
    for (const arm of arms) {
      const readSelection = (request: SessionsListParams) =>
        roster.withAgentRosterFactsBatch(cfg, () => arm.select(arm.prepare(request)));
      const firstRequest = requests[0]!;
      const firstCpuStart = process.threadCpuUsage();
      const firstWallStart = performance.now();
      const first = readSelection(firstRequest);
      const firstCpu = process.threadCpuUsage(firstCpuStart);
      console.error(
        JSON.stringify({
          firstSearch: name,
          search: firstRequest.search,
          arm: arm.name,
          cpuMs: (firstCpu.user + firstCpu.system) / 1000,
          wallMs: performance.now() - firstWallStart,
        }),
      );
      for (const request of requests.slice(0, -1)) {
        const prefix = `${name}:${request.search}`;
        const selected = request === firstRequest ? first : readSelection(request);
        const result = digest(selected);
        assert.equal(result, golden[prefix] ?? result, `base/candidate result equality: ${prefix}`);
        golden[prefix] = result;
      }
      const expected = requests.length === 1 ? first : readSelection(opts);
      if (requests.length > 1) {
        assert(
          first.totalCount > expected.totalCount && expected.totalCount > 0,
          "typing narrows the result set",
        );
      }
      if (search === "running" || search === "idle") {
        assert(expected.totalCount > 0, `${search} must exercise its real active-run branch`);
        assert(expected.totalCount < sessions, `${search} must distinguish the mixed run states`);
      }
      if (golden[name]) {
        assert.equal(digest(expected), golden[name], "base/candidate result equality");
      }
      golden[name] = digest(expected);
      for (let index = 0; index < warmup; index++) {
        for (const request of requests) {
          roster.withAgentRosterFactsBatch(cfg, () => arm.select(arm.prepare(request)));
        }
      }
    }
    const count = iterations / pairs;
    for (let pair = 0; pair < pairs; pair++) {
      for (const arm of pair % 2 ? arms.toReversed() : arms) {
        const read = (request: SessionsListParams) =>
          roster.withAgentRosterFactsBatch(cfg, () => arm.select(arm.prepare(request)));
        let targetReads = 0;
        let modelFactsReads = 0;
        let sharingChecks = 0;
        let ownerProjections = 0;
        const counted = arm.prepare();
        const originalTarget = counted.getTarget;
        const originalModelFacts = counted.getModelFacts;
        const originalFilter = counted.entryFilter;
        if (originalFilter) {
          counted.entryFilter = (...args) => {
            sharingChecks++;
            return originalFilter(...args);
          };
        }
        const identityProjection = counted.getRowContext().identityProjection;
        const originalOwner = identityProjection?.owner;
        if (identityProjection && originalOwner) {
          identityProjection.owner = (...args) => {
            ownerProjections++;
            return originalOwner(...args);
          };
        }
        counted.getTarget = (key) => {
          targetReads++;
          return originalTarget(key);
        };
        counted.getModelFacts = (key) => {
          modelFactsReads++;
          assert(originalModelFacts);
          return originalModelFacts(key);
        };
        const expected = roster.withAgentRosterFactsBatch(cfg, () => arm.select(counted));
        if (identityProjection && originalOwner) {
          identityProjection.owner = originalOwner;
        }
        global.gc();
        await nextTurn();
        const collections: PerformanceEntry[] = [];
        const observer = new PerformanceObserver((list) => collections.push(...list.getEntries()));
        observer.observe({ entryTypes: ["gc"] });
        if (values.mode === "allocation") {
          await inspector.post("HeapProfiler.startSampling", {
            samplingInterval: 4096,
            includeObjectsCollectedByMajorGC: true,
            includeObjectsCollectedByMinorGC: true,
          });
        }
        const hostLoad = loadavg();
        const before = process.threadCpuUsage();
        const start = performance.now();
        let returned = 0;
        let last = expected;
        const wallSamples: number[] = [];
        for (let index = 0; index < count; index++) {
          const started = performance.now();
          for (const request of requests) {
            last = read(request);
          }
          wallSamples.push(performance.now() - started);
          returned += last.entries.length;
        }
        const elapsedMs = performance.now() - start;
        const used = process.threadCpuUsage(before);
        const profile =
          values.mode === "allocation"
            ? (await inspector.post("HeapProfiler.stopSampling")).profile
            : undefined;
        await nextTurn();
        await nextTurn();
        collections.push(...observer.takeRecords());
        observer.disconnect();
        assert.equal(returned, expected.entries.length * count);
        assert.equal(digest(last), golden[name]);
        results.push({
          search: name,
          arm: arm.name,
          pair,
          iterations: count,
          requestsPerIteration: requests.length,
          matched: expected.totalCount,
          returned: expected.entries.length,
          filterTargetReads: targetReads,
          filterModelFactsReads: modelFactsReads,
          sharingChecks,
          ownerProjections,
          hostLoad,
          cpuMsPerCall: (used.user + used.system) / 1000 / count,
          wallMsPerCall: elapsedMs / count,
          wallP95Ms: wallSamples.toSorted((a, b) => a - b)[Math.ceil(count * 0.95) - 1],
          allocatedBytesPerCall: profile ? allocationBytes(profile.head) / count : undefined,
          gcMsPerCall: collections.reduce((sum, entry) => sum + entry.duration, 0) / count,
          gcCount: collections.length,
          gcMaxMs: Math.max(0, ...collections.map((entry) => entry.duration)),
          memory: process.memoryUsage(),
        });
        console.error(
          JSON.stringify({
            completed: name,
            arm: arm.name,
            pair,
            mode: values.mode,
            iterations: count,
          }),
        );
      }
    }
  }
  const responseGolden: Record<string, string> = {};
  for (const [name, request] of responseRequests) {
    assert(baseLists);
    const baseline = await baseLists.listProjectedSessions(request);
    const candidate = await candidateLists.listProjectedSessions(request);
    assert.equal(typeof candidate.rowsRevision, typeof baseline.rowsRevision);
    const responseDigest = digest({ ...candidate, rowsRevision: undefined });
    assert.equal(
      responseDigest,
      digest({ ...baseline, rowsRevision: undefined }),
      `response equality excluding random rowsRevision: ${name}`,
    );
    responseGolden[name] = responseDigest;
  }
  if (values.golden) {
    assert.deepEqual(golden, JSON.parse(readFileSync(values.golden, "utf8")));
  }
  writeFileSync(path.join(root, "golden.json"), JSON.stringify(golden, null, 2));
  const result = {
    node: process.version,
    sourceSha256,
    qualifiedModels: values["qualified-models"],
    modelFactsSourceSha256: values["base-model-facts"]
      ? [
          values["base-model-facts"],
          values["candidate-model-facts"] ??
            new URL("../../src/gateway/session-row-model-facts.ts", import.meta.url),
        ].map((source) => createHash("sha256").update(readFileSync(source)).digest("hex"))
      : undefined,
    baseSourceSha256:
      values["base-list"] || values["base-filter"] || values["base-model-facts"]
        ? createHash("sha256")
            .update(
              readFileSync(
                (values["base-list"] ?? values["base-filter"] ?? values["base-model-facts"])!,
              ),
            )
            .digest("hex")
        : undefined,
    mode: values.mode,
    sessions,
    warmup,
    shape,
    results,
    aggregates: Object.fromEntries(
      Object.entries(Object.groupBy(results, (sample) => `${sample.arm}:${sample.search}`)).map(
        ([key, samples]) => {
          assert(samples);
          const mean = (pick: (sample: NonNullable<typeof samples>[number]) => number) =>
            samples.reduce((sum, sample) => sum + pick(sample), 0) / samples.length;
          return [
            key,
            {
              iterations: samples.reduce((sum, sample) => sum + sample.iterations, 0),
              cpuMsPerCall: mean((sample) => sample.cpuMsPerCall),
              wallMsPerCall: mean((sample) => sample.wallMsPerCall),
              allocatedBytesPerCall:
                values.mode === "allocation"
                  ? mean((sample) => sample.allocatedBytesPerCall!)
                  : undefined,
              gcMsPerCall: mean((sample) => sample.gcMsPerCall),
            },
          ];
        },
      ),
    ),
    golden,
    responseGolden,
    scope:
      "Real resident selection/filter/model-facts owners; no WebSocket or model turn load. Allocation-pass timing is diagnostic only.",
  };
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
  memory.subagentRuns.clear();
  config.clearRuntimeConfigSnapshot();
  await agentDb.closeOpenClawAgentDatabasesAsync();
  await stateDb.closeOpenClawStateDatabaseAsync();
}
