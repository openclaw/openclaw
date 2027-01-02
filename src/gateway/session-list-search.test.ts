import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { expect, onTestFinished, test, vi } from "vitest";
import { SessionRunStatusSchema } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import * as harnessPolicy from "../agents/harness/policy.js";
import { registerAgentHarness } from "../agents/harness/registry.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../agents/harness/types.js";
import { resolveSessionModelIdentityRef } from "../agents/session-model-ref.js";
import { buildSubagentRunReadIndexFromRuns } from "../agents/subagents/registry/subagent-registry-queries.js";
import {
  isTerminalSessionStatus,
  SESSION_TOTAL_TOKENS_VERSION,
  type SessionEntry,
} from "../config/sessions/types.js";
import type { ProviderNormalizeModelIdContext } from "../plugins/provider-runtime.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { formatAgentRuntimeLabel } from "../shared/agent-runtime-display.js";
import * as searchCase from "../shared/search-case.js";
import { formatGoalSummary } from "../shared/session-goal-display.js";
import { isSessionRunStateActive } from "../shared/session-run-state.js";
import { normalizeSessionSearchText } from "../shared/session-search-text.js";
import { createSessionGoalFixture } from "./session-goal.test-support.js";
import { filterSessionEntries, type SessionListFilterParams } from "./session-list-filters.js";
import {
  readSessionListSelectionFacts,
  type SessionListModelFactsLookup,
} from "./session-list-target.js";
import * as modelFacts from "./session-row-model-facts.js";
import { createSessionRowModelFactsReader } from "./session-row-projection-materialize.js";
import { createSessionRowProjectionFixture } from "./session-row-projection.test-support.js";
import {
  projectGatewaySessionActiveRun,
  projectGatewaySessionRunState,
  resolveGatewaySessionDisplayName,
  resolveGatewaySessionKind,
  resolveGatewaySessionGoal,
} from "./session-utils-display.js";
import { buildSessionListRowMetadataContext } from "./session-utils-projection.js";

const now = 1_800_000_000_000;
const searchKeys = (params: SessionListFilterParams) =>
  filterSessionEntries(params).entries.map(([key]) => key);

function searchTargets(rows: [string, SessionEntry][]) {
  return new Map(
    rows.map(([key, entry]) => [
      key,
      { agentId: key.split(":")[1]!, entry, selection: readSessionListSelectionFacts(key, entry) },
    ]),
  );
}

type ModelSearchRow =
  Parameters<typeof modelFacts.prepareSessionRowModelSearch>[0]["rows"] extends Iterable<infer Row>
    ? Row
    : never;
function searchFixture(
  rows: [string, SessionEntry][],
  overrides: Partial<SessionListFilterParams>,
  extraFacts?: (key: string) => Partial<ModelSearchRow>,
) {
  const rowContext = overrides.getRowContext?.() ?? buildSessionListRowMetadataContext({ now });
  const targets = searchTargets(rows);
  const params: SessionListFilterParams = {
    cfg: {},
    opts: {},
    now,
    entries: () => rows,
    getTarget: (key) => targets.get(key),
    configuredAgentIds: new Set([...targets.values()].map((target) => target.agentId)),
    getRowContext: () => rowContext,
    involvementKeys: () => new Set(),
    getModelFacts: (key) =>
      modelFacts.readSessionRowModelFacts({
        cfg: params.cfg,
        key,
        ...targets.get(key)!,
        rowContext,
        modelCatalog: params.modelCatalog,
        preparedRuntimeOwnership: null,
        preparedAcpMeta: null,
        preparedModelMetadata: null,
        source: { entry: targets.get(key)!.entry, readSourceEntry: () => undefined },
        ...extraFacts?.(key),
      }),
    modelSearchMayMatch: (search) =>
      modelFacts.prepareSessionRowModelSearch({
        cfg: params.cfg,
        modelCatalog: params.modelCatalog,
        rowContext,
        rows: rows.map(([key]) => ({ ...targets.get(key)!, ...extraFacts?.(key) })),
      })(search),
    ...overrides,
  };
  return { params, rowContext, targets };
}

test("rejects metadata misses before checking access once model fields cannot match", () => {
  const visible = "agent:main:visible";
  const hidden = "agent:main:hidden";
  const { params } = searchFixture(
    [
      ["agent:main:first", { sessionId: "first", updatedAt: now, label: "first" }],
      ["agent:main:second", { sessionId: "second", updatedAt: now, label: "second" }],
      [visible, { sessionId: "visible", updatedAt: now, label: "one needle" }],
      [hidden, { sessionId: "hidden", updatedAt: now, label: "two needles" }],
    ],
    { opts: { search: "needle" } },
  );
  const disclosed: string[] = [];
  params.entryFilter = (key) => {
    disclosed.push(key);
    return key !== hidden;
  };
  expect(searchKeys(params)).toEqual([visible]);
  expect(disclosed).toEqual(["agent:main:first", visible, hidden]);
});

test("key searches skip unrelated targets but keep title matches and check access in order", () => {
  const key = "agent:main:review";
  const other = "agent:main:notes";
  const hidden = `${key}-private`;
  const { params } = searchFixture(
    [
      ["agent:main:unrelated", { sessionId: "other", updatedAt: now }],
      [other, { sessionId: "notes", updatedAt: now, label: "Agent — Main Review" }],
      [hidden, { sessionId: "hidden", updatedAt: now }],
      [key, { sessionId: "review", updatedAt: now }],
    ],
    { opts: { search: other } },
  );
  expect(searchKeys(params)).toEqual([other]);
  using targets = vi.spyOn(params, "getTarget");
  params.opts.search = key;
  params.entryFilter = (candidate) => candidate !== hidden;
  expect(searchKeys(params)).toEqual([other, key]);
  expect(targets).toHaveBeenCalledTimes(3);
  params.identityNames = new Map([["main", key]]);
  expect(searchKeys(params)).toEqual(["agent:main:unrelated", other, key]);
});

test("a tool page scans through one lookahead match and leaves full roster reads exhaustive", () => {
  const rows: [string, SessionEntry][] = Array.from({ length: 32 }, (_, index) => [
    `agent:main:inventory-${index}`,
    { sessionId: String(index), updatedAt: now - index, label: "matching inventory" },
  ]);
  const { params } = searchFixture(rows, { opts: { search: "matching" } });
  let checks = 0;
  params.entryFilter = () => ++checks % 2 === 0;
  const window = { offset: 3, limit: 4, ownerLimit: 0 };
  const tool = filterSessionEntries({ ...params, pageOnly: true }, window);
  expect(checks).toBe(16);
  expect(tool.totalCount).toBe(8);
  checks = 0;
  const roster = filterSessionEntries(params, window);
  expect(checks).toBe(32);
  expect(roster.totalCount).toBe(16);
  expect(tool.entries).toEqual(roster.entries);
});

test("unchanged goal searches normalize only the query and refresh with the entry revision", () => {
  const rows: [string, SessionEntry][] = Array.from({ length: 40 }, (_, index) => [
    `agent:main:goal-${index}`,
    {
      sessionId: `session-${index}`,
      updatedAt: now,
      totalTokens: 1200,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      goal: createSessionGoalFixture(`goal-${index}`, "Investigate 日本語 🦞 MiXeD", {
        tokenBudget: 2000,
        tokensUsed: 1200,
      }),
    },
  ]);
  const { params, targets } = searchFixture(rows, { modelSearchMayMatch: () => false });
  using lower = vi.spyOn(searchCase, "foldSearchCase");
  for (const search of ["日本語", "🦞", "MIXED", "Pursuing goal (1.2k/2k)"]) {
    params.opts = { search };
    expect(searchKeys(params)).toEqual(rows.map(([key]) => key));
    lower.mockClear();
    params.now += 1000;
    expect(searchKeys(params)).toEqual(rows.map(([key]) => key));
    expect(lower.mock.calls).toEqual([[search]]);
  }
  const [key, previous] = rows[0]!;
  rows[0] = [
    key,
    { ...previous, goal: { ...previous.goal!, status: "budget_limited", tokensUsed: 2500 } },
  ];
  targets.set(key, searchTargets([rows[0]]).get(key)!);
  params.opts = { search: "Goal unmet (2.5k/2k)" };
  expect(searchKeys(params)).toEqual([key]);
  rows[0] = [key, { ...rows[0][1], goal: undefined }];
  targets.set(key, searchTargets([rows[0]]).get(key)!);
  expect(searchKeys(params)).toEqual([]);
});

test("non-status vocabulary misses skip per-row run state and model facts", () => {
  const projectActiveRun = vi.fn(() => ({ active: false }));
  const rows = Array.from({ length: 40 }, (_, index): [string, SessionEntry] => [
    `agent:main:thread-${index}`,
    {
      sessionId: `session-${index}`,
      updatedAt: index,
      providerOverride: "fixture",
      modelOverride: "raw-alias",
    },
  ]);
  const normalizeModelId = vi.fn(({ modelId }: ProviderNormalizeModelIdContext) =>
    modelId === "raw-alias" ? "hidden-canonical" : modelId,
  );
  const registry = createEmptyPluginRegistry();
  registry.providers.push({
    pluginId: "fixture",
    source: "fixture.ts",
    provider: { id: "fixture", label: "Fixture", auth: [], normalizeModelId },
  });
  const { params, rowContext } = searchFixture(rows, {
    cfg: { agents: { defaults: { model: "openai/gpt-4.1" }, entries: { main: {} } } },
    opts: { search: "zz-no-match" },
    modelCatalog: [{ provider: "fixture", id: "raw-alias", name: "Fixture" }],
    projectActiveRun,
  });
  using getModelFacts = vi.spyOn(params, "getModelFacts");
  const display = vi.spyOn(rowContext.subagentRuns, "getSessionDisplayFacts");
  withPluginRuntimeRegistryScope(registry, () => {
    using probe = vi.spyOn(String.prototype, "includes");
    expect(filterSessionEntries(params).entries).toEqual([]);
    expect(probe.mock.contexts.filter((field) => field === "").length).toBe(0);
    expect(projectActiveRun).not.toHaveBeenCalled();
    expect(getModelFacts).not.toHaveBeenCalled();
    expect(normalizeModelId).toHaveBeenCalledOnce();
    expect(display.mock.calls.length).toBeLessThanOrEqual(rows.length);
    params.opts.search = rows.at(-1)![0];
    expect(searchKeys(params)).toEqual([rows.at(-1)![0]]);
    expect(getModelFacts).not.toHaveBeenCalled();
    normalizeModelId.mockClear();
    params.opts.search = "hidden-canonical";
    expect(searchKeys(params)).toEqual(rows.map(([key]) => key));
    expect(getModelFacts).toHaveBeenCalledTimes(rows.length);
    expect(normalizeModelId).toHaveBeenCalledTimes(rows.length + 1);
  });
});

test("normalizes qualified model names once and bare names for each default provider", () => {
  const registry = createEmptyPluginRegistry();
  const normalized: string[] = [];
  for (const id of ["first", "second"]) {
    registry.providers.push({
      pluginId: id,
      source: "fixture.ts",
      provider: {
        id,
        label: id,
        auth: [],
        normalizeModelId: ({ modelId }) => {
          if (modelId === "primary") {
            return modelId;
          }
          normalized.push(`${id}/${modelId}`);
          return `canonical-${id}-${modelId}`;
        },
      },
    });
  }
  const { params, rowContext } = searchFixture([], {
    cfg: {
      agents: {
        defaults: { models: { "first/shared": {}, "first/nested/name": {}, bare: {} } },
        entries: { main: { model: "first/primary" }, other: { model: "second/primary" } },
      },
    },
    modelCatalog: [{ provider: "first", id: "shared", name: "Shared" }],
  });
  withPluginRuntimeRegistryScope(registry, () => {
    const matches = modelFacts.prepareSessionRowModelSearch({
      cfg: params.cfg,
      modelCatalog: params.modelCatalog,
      rowContext,
      rows: [],
    });
    expect(matches("canonical-first-shared")).toBe(true);
    expect(matches("canonical-first-nested/name")).toBe(true);
    expect(matches("canonical-first-bare")).toBe(true);
    expect(matches("canonical-second-bare")).toBe(true);
    expect(normalized.toSorted()).toEqual([
      "first/bare",
      "first/nested/name",
      "first/shared",
      "second/bare",
    ]);
  });
});

test("sigma searches reach literal goals and prepared model identities", () => {
  const goalKey = "agent:main:goal";
  const modelKey = "agent:main:model";
  const { params } = searchFixture(
    [
      [
        goalKey,
        {
          sessionId: "goal",
          updatedAt: now,
          goal: createSessionGoalFixture("goal", "ΕΛΕΓΧΟΣ — Cafe\u0301"),
        },
      ],
      [modelKey, { sessionId: "model", updatedAt: now }],
    ],
    { cfg: { agents: { defaults: { model: "fixture/default" }, entries: { main: {} } } } },
    (key) => ({
      preparedRuntimeOwnership:
        key === modelKey
          ? {
              model: "native",
              auth: "native",
              modelRef: { provider: "fixture", model: "ΟΔΗΓΟΣ" },
            }
          : null,
      preparedAcpMeta: null,
    }),
  );
  for (const search of ["Σ", "σ", "ς"]) {
    params.opts = { search };
    expect(searchKeys(params), search).toEqual([goalKey, modelKey]);
  }
  for (const search of ["café", "ελεγχος cafe"]) {
    params.opts = { search };
    expect(searchKeys(params), search).toEqual([]);
  }
});

test("keeps model search vocabulary across display-only row updates", () => {
  const key = "agent:main:search";
  const entry = {
    sessionId: "search",
    updatedAt: 1,
    modelProvider: "fixture",
    model: "first-model",
  };
  const cfg = { agents: { defaults: { model: "fixture/auto-model" } } };
  const reader = createSessionRowProjectionFixture({ cfg, store: { [key]: entry } });
  const { params } = searchFixture([[key, entry]], { cfg });
  onTestFinished(() => reader.dispose());
  using preparations = vi.spyOn(modelFacts, "prepareSessionRowModelSearch");
  expect(reader.modelSearchMayMatch("first-model")).toBe(true);
  expect(reader.modelSearchMayMatch("unmatched")).toBe(false);
  expect(preparations).toHaveBeenCalledOnce();
  reader.setEntry(key, { ...entry, label: "new title", updatedAt: 2 });
  expect(reader.modelSearchMayMatch("first-model")).toBe(true);
  expect(reader.modelSearchMayMatch("unmatched")).toBe(false);
  expect(preparations).toHaveBeenCalledOnce();
  reader.setEntry(key, { ...entry, model: "next-model" });
  expect(reader.modelSearchMayMatch("next-model")).toBe(true);
  expect(reader.modelSearchMayMatch("first-model")).toBe(false);
  expect(preparations).toHaveBeenCalledTimes(2);
  for (const alias of ["first-scope", "second-scope", "first-scope"]) {
    const registry = createEmptyPluginRegistry();
    registry.providers.push({
      pluginId: "fixture",
      source: "fixture.ts",
      provider: {
        id: "fixture",
        label: "Fixture",
        auth: [],
        normalizeModelId: ({ modelId }) => (modelId === "next-model" ? alias : modelId),
      },
    });
    withPluginRuntimeRegistryScope(registry, () => {
      expect(reader.modelSearchMayMatch(alias)).toBe(true);
      expect(reader.modelSearchMayMatch("other-scope")).toBe(false);
      expect(reader.modelSearchMayMatch("late-runtime")).toBe(false);
      const scans = preparations.mock.calls.length;
      const supports = vi.fn(() => ({ supported: true as const }));
      registerAgentHarness({
        id: "late-runtime",
        label: "Late runtime",
        supports,
        runAttempt: () => {
          throw new Error("Search must not execute a turn");
        },
      });
      expect(params.getModelFacts!(key).thinkingProjection.agentRuntime.id).toBe("late-runtime");
      supports.mockClear();
      expect(reader.modelSearchMayMatch("late-runtime")).toBe(true);
      expect(supports).not.toHaveBeenCalled();
      expect(preparations).toHaveBeenCalledTimes(scans);
    });
  }
});

test("keeps model search vocabulary until a subagent run adds a model", () => {
  const cfg = { agents: { defaults: { model: "fixture/auto-model" } } };
  const run = (runId: string, model: string, startedAt = now - 1000) => ({
    runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    requesterSessionKey: "agent:main:parent",
    requesterDisplayKey: "parent",
    task: "Synthetic search",
    cleanup: "keep" as const,
    createdAt: now - 2000,
    model,
    execution: { status: "running" as const, startedAt },
  });
  const first = run("first", "fixture/first-model");
  let subagentRuns = buildSubagentRunReadIndexFromRuns({
    runs: new Map([[first.runId, first]]),
    inMemoryRuns: [first],
    now,
  });
  const change = (next: ReturnType<typeof run>) => {
    const changes = new Map([[next.runId, next]]);
    const previous = subagentRuns.revision;
    subagentRuns = subagentRuns.patch(changes, changes, now);
    expect(subagentRuns.revision).not.toBe(previous);
  };
  const metadata = buildSessionListRowMetadataContext({ now, subagentRuns });
  const reader = createSessionRowModelFactsReader({
    rows: new Map(),
    rowsForKey: () => [],
    dirty: new Set(),
    onFactsChange: () => {},
    readSourceEntry: () => undefined,
    state: () => ({ cfg, modelCatalog: undefined, rowContext: { ...metadata, subagentRuns } }),
  });
  using preparations = vi.spyOn(modelFacts, "prepareSessionRowModelSearch");
  expect(reader.modelSearchMayMatch("first-model")).toBe(true);
  expect(reader.modelSearchMayMatch("second-model")).toBe(false);
  for (let index = 1; index <= 3; index++) {
    change(run("first", "fixture/first-model", now - index));
    change(run(`sibling-${index}`, "fixture/first-model"));
    expect(reader.modelSearchMayMatch("first-model")).toBe(true);
    expect(reader.modelSearchMayMatch("second-model")).toBe(false);
  }
  expect(preparations).toHaveBeenCalledOnce();
  change(run("second", "fixture/second-model"));
  expect(reader.modelSearchMayMatch("second-model")).toBe(true);
  expect(preparations).toHaveBeenCalledTimes(2);
});

test("native models and prepared runtime labels outside the catalog retain their matches", () => {
  using policies = vi.spyOn(harnessPolicy, "resolveAgentHarnessPolicy");
  const cfg = {
    agents: {
      defaults: { model: "short", models: { "openai/gpt-4.1": { alias: "short" } } },
      entries: { main: {} },
    },
  };
  const key = "agent:main:fixture";
  const entry: SessionEntry = { sessionId: "fixture", updatedAt: now, status: "done" };
  const ownership: AgentHarnessSessionRuntimeOwnership = {
    model: "native",
    auth: "native",
    modelRef: { provider: "fixture-native", model: "native-only-target" },
  };
  const acp: NonNullable<SessionEntry["acp"]> = {
    backend: "fixture-runtime",
    agent: "main",
    runtimeSessionName: key,
    mode: "persistent",
    state: "idle",
    lastActivityAt: now,
  };
  const { params } = searchFixture(
    [[key, entry]],
    {
      cfg,
      modelCatalog: [],
      projectActiveRun: () => ({ active: false }),
    },
    () => ({ preparedRuntimeOwnership: ownership, preparedAcpMeta: acp }),
  );
  const getModelFacts = vi.fn(params.getModelFacts!);
  params.getModelFacts = getModelFacts;
  const assertSearch = (search: string, factReads: number) => {
    params.opts = { search };
    const expected = eagerSearch(params, key, entry);
    getModelFacts.mockClear();
    expect(searchKeys(params), search).toEqual(expected ? [key] : []);
    expect(getModelFacts.mock.calls.length, search).toBe(factReads);
    return expected;
  };
  for (const model of ["native-only-target", "different-native-target"]) {
    ownership.modelRef = { provider: "fixture-native", model };
    for (const [search, factReads] of [
      [model, 1],
      [`fixture-native/${model}`, 1],
      ["fixture-runtime", 1],
      ["running", 0],
      ["idle", 0],
      ["zz-no-match", 0],
    ] as const) {
      assertSearch(search, factReads);
    }
  }
  ownership.modelRef = undefined;
  for (const [search, factReads] of [
    ["gpt-4.1", 0],
    ["openai/gpt-4.1", 0],
    ["short", 1],
  ] as const) {
    expect(assertSearch(search, factReads), search).toBe(search !== "short");
  }
  params.projectActiveRun = () => ({ active: true });
  expect(assertSearch("running", 0)).toBe(true);
  acp.backend = "agent:fixture-runtime";
  expect(assertSearch(acp.backend, 0)).toBe(false);
  expect(assertSearch("agent:main:fix", 0)).toBe(true);
  expect(policies).not.toHaveBeenCalled();
});

test("model search does not match an ACP child by its harness model", () => {
  const shared = "shared-harness-model";
  const rows: [string, SessionEntry][] = [
    ["agent:main:acp:child", { sessionId: "child", updatedAt: now }],
    [
      "agent:main:selected",
      {
        sessionId: "selected",
        updatedAt: now - 1,
        providerOverride: "anthropic",
        modelOverride: shared,
      },
    ],
  ];
  const { params } = searchFixture(rows, { opts: { search: shared } }, (key) => ({
    preparedAcpMeta:
      key === "agent:main:acp:child"
        ? {
            backend: "acpx",
            agent: "antigravity",
            runtimeSessionName: "child",
            mode: "oneshot",
            state: "idle",
            lastActivityAt: now,
            runtimeOptions: { model: shared },
          }
        : null,
  }));
  expect(searchKeys(params)).toEqual(["agent:main:selected"]);
});

function eagerSearchFields(params: SessionListFilterParams, key: string, entry: SessionEntry) {
  const target = params.getTarget(key)!;
  const rowContext = params.getRowContext();
  const storeKey = target.storeKey ?? key;
  const titles = [
    entry.label,
    entry.subject,
    entry.category,
    entry.displayName ?? entry.label,
    resolveGatewaySessionDisplayName(storeKey, entry),
  ];
  const fields = [storeKey, entry.sessionId, ...titles, resolveGatewaySessionKind(storeKey, entry)];
  const models: Array<string | undefined> = [];
  const modelFields = (identity: { provider?: string; model?: string }) => {
    const provider = identity.provider?.trim();
    const model = identity.model?.trim();
    models.push(provider, model, provider && model ? `${provider}/${model}` : undefined);
  };
  modelFields({ provider: entry.modelProvider, model: entry.model });
  const run = projectGatewaySessionRunState({
    key: storeKey,
    entry,
    now: params.now,
    rowContext,
  }).fields;
  const state = projectGatewaySessionActiveRun(
    params.projectActiveRun?.(key, entry, target.agentId),
    run.status,
  );
  const goal = resolveGatewaySessionGoal(entry, params.now);
  fields.push(
    state.status,
    isSessionRunStateActive(state)
      ? "live running"
      : state.hasActiveRun === false
        ? "idle"
        : undefined,
    goal
      ? `${goal.objective} ${goal.status} ${formatGoalSummary(goal)} ${goal.lastStatusNote ?? ""}`
      : undefined,
    params.identityNames?.get(target.agentId),
  );
  const source = params.getModelFacts!(key);
  if (!normalizeLowercaseStringOrEmpty(params.opts.search).startsWith("agent:")) {
    modelFields(
      resolveSessionModelIdentityRef(
        params.cfg,
        entry,
        target.agentId,
        rowContext.subagentRuns.getSessionDisplayFacts(storeKey)?.model,
        {
          allowPluginNormalization: false,
          configuredDefaultModelByAgent: rowContext.configuredDefaultModelByAgent,
        },
      ) ?? {},
    );
    modelFields(source.selectedModel ?? {});
    modelFields(source.rowModelIdentity);
    models.push(formatAgentRuntimeLabel(source.thinkingProjection.agentRuntime));
  }
  return { fields: [...fields, ...models], models, titles };
}

function eagerSearch(params: SessionListFilterParams, key: string, entry: SessionEntry) {
  const search = normalizeLowercaseStringOrEmpty(params.opts.search);
  if (!search) {
    return true;
  }
  const { fields, titles } = eagerSearchFields(params, key, entry);
  const titleSearch = normalizeSessionSearchText(search);
  return (
    fields.some(
      (field) =>
        typeof field === "string" && normalizeLowercaseStringOrEmpty(field).includes(search),
    ) ||
    Boolean(
      titleSearch &&
      titles.some((field) => normalizeSessionSearchText(field).includes(titleSearch)),
    )
  );
}

test("search preserves the eager predicate's rows and order across vocabulary substrings and request scopes", () => {
  let seed = 242;
  const choose = <T>(items: readonly T[]): T => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return items[(seed >>> 0) % items.length]!;
  };
  const statuses = SessionRunStatusSchema.anyOf.map((status) => status.const);
  const persistedStatuses = statuses.filter(isTerminalSessionStatus);
  const providers = [undefined, "openai", "anthropic"];
  const models = [undefined, "gpt-4.1", "claude-sonnet-4", "vendor/custom"];
  const rows = Array.from({ length: 64 }, (_, index): [string, SessionEntry] => [
    `agent:${index % 2 ? "main" : "research"}:thread-${index}`,
    {
      sessionId: `row-${index}`,
      updatedAt: index,
      displayName: choose([
        undefined,
        "Per-session controls",
        "München",
        "한국어",
        "日本語 🦞 MiXeD",
      ]),
      label: choose([undefined, "Sparse title", "Investigation"]),
      status: choose([undefined, ...persistedStatuses]),
      modelProvider: choose(providers),
      model: choose(models),
      providerOverride: choose(providers),
      modelOverride: choose(models),
      modelOverrideRouteResolution: choose([undefined, "resolved"] as const),
      modelOverrideFallbackOriginProvider: choose(providers),
      modelOverrideFallbackOriginModel: choose(models),
      goal:
        index % 3
          ? undefined
          : createSessionGoalFixture(`goal-${index}`, "Investigate sparse targets", {
              status: "paused",
              tokensUsed: 1200,
              lastStatusNote: "Waiting for review",
            }),
    },
  ]);
  const runs = rows
    .filter((_, index) => index % 5 === 0)
    .map(([key], index) => ({
      runId: `run-${index}`,
      childSessionKey: key,
      requesterSessionKey: "agent:main:parent",
      requesterDisplayKey: "parent",
      task: "Synthetic search",
      cleanup: "keep" as const,
      createdAt: now - 2000,
      model: choose(["openai/gpt-4.1", "anthropic/claude-sonnet-4", "vendor/other"]),
      execution: { status: "terminal" as const, startedAt: now - 1000, endedAt: now - 100 },
    }));
  const rowContext = buildSessionListRowMetadataContext({
    now,
    subagentRuns: buildSubagentRunReadIndexFromRuns({
      runs: new Map(runs.map((run) => [run.runId, run])),
      now,
    }),
  });
  const facts = new Map<string, ReturnType<SessionListModelFactsLookup>>(
    rows.map(([key], index): [string, ReturnType<SessionListModelFactsLookup>] => [
      key,
      {
        selectedModel: {
          provider: choose(providers) ?? "openai",
          model: choose(models) ?? "gpt-4.1",
          storedOverrideSource: null,
        },
        rowModelIdentity: { provider: choose(providers), model: choose(models) },
        thinkingProjection: {
          agentRuntime: {
            id: choose(["openclaw", "codex", "acp"]),
            source: "implicit",
            ...(index % 2 ? { fallback: "portable-mode" } : {}),
          },
          acpMeta: undefined,
        },
      },
    ]),
  );
  const { params } = searchFixture(
    rows,
    {
      cfg: {
        agents: {
          defaults: { model: "openai/gpt-4.1" },
          entries: { main: {}, research: { model: "anthropic/claude-sonnet-4" } },
        },
      },
      getModelFacts: (key) => facts.get(key)!,
      identityNames: new Map([
        ["main", "Helpful Assistant"],
        ["research", "Research Partner"],
      ]),
      getRowContext: () => rowContext,
      projectActiveRun: (_key, entry) => ({
        active: entry.updatedAt! % 4 === 0,
        status: entry.updatedAt! % 8 ? undefined : "queued",
      }),
    },
    (key) => ({ materialized: { source: facts.get(key)! } }),
  );
  const vocabulary = [
    "",
    "zz-no-match",
    "live running",
    "idle",
    ...statuses,
    "Helpful Assistant",
    "Research Partner",
    "gpt-4.1",
    "openai/gpt-4.1",
    "anthropic/claude-sonnet-4",
    "vendor/custom",
    "openclaw",
    "codex",
    "acp",
    "Pursuing goal",
    "Goal paused (1.2k used)",
    "Waiting for review",
    "per session controls",
    "München",
    "한국어",
    "日本語",
    "🦞",
    "MIXED",
    "agent:main",
  ];
  const searches = [...vocabulary];
  const modelFields = rows.flatMap(([key, entry]) => eagerSearchFields(params, key, entry).models);
  for (const field of new Set(modelFields.map(normalizeLowercaseStringOrEmpty))) {
    for (const query of [field, field.slice(1), field.slice(0, -1)]) {
      if (query) {
        expect(params.modelSearchMayMatch!(query), query).toBe(true);
        searches.push(query);
      }
    }
  }
  for (let index = 0; index < 256; index++) {
    const word = choose(vocabulary);
    const start = choose(Array.from({ length: word.length + 1 }, (_, i) => i));
    searches.push(word.slice(start, start + 1 + (index % 16)));
  }
  for (const search of searches) {
    params.opts = { search };
    const expected = rows
      .filter(([key, entry]) => eagerSearch(params, key, entry))
      .map(([key]) => key);
    expect(searchKeys(params), search).toEqual(expected);
  }
});

test("title-only search finds an archived title beyond metadata matches without exposing private rows", () => {
  const rows: [string, SessionEntry][] = [
    ...Array.from({ length: 10 }, (_, index): [string, SessionEntry] => [
      `agent:main:metadata-${index}`,
      {
        sessionId: `metadata-${index}`,
        updatedAt: now - index,
        model: "gpt-model",
        label: "Other work",
        archivedAt: now,
      },
    ]),
    [
      "agent:main:private",
      { sessionId: "private", updatedAt: now - 11, label: "GPT private plan", archivedAt: now },
    ],
    [
      "agent:main:target",
      { sessionId: "target", updatedAt: now - 12, displayName: "GPT migration", archivedAt: now },
    ],
  ];
  const { params } = searchFixture(rows, {
    opts: { search: "gpt", archived: true, searchTitlesOnly: true },
    entryFilter: (key) => key !== "agent:main:private",
  });
  const result = filterSessionEntries(params, { offset: 0, limit: 10, ownerLimit: 0 });
  expect(result.entries.map(([key]) => key)).toEqual(["agent:main:target"]);
  expect(result.totalCount).toBe(1);
  params.opts = { search: "gpt", archived: true };
  expect(searchKeys(params)).toHaveLength(11);
  params.opts = { search: "gpt", archived: true, searchTitlesOnly: true };
  using lower = vi.spyOn(searchCase, "foldSearchCase");
  expect(searchKeys(params)).toEqual(["agent:main:target"]);
  expect(lower.mock.calls).toEqual([["gpt"]]);
});

test("matches Unicode within a field without matching across field boundaries", () => {
  const key = "agent:main:joined-fields";
  const { params } = searchFixture(
    [
      [
        key,
        {
          sessionId: "fields",
          updatedAt: now,
          label: "alpha",
          subject: "beta",
          category: "Group category",
          displayName: "Cafe\u0301—Σ A\0B",
        },
      ],
    ],
    { modelSearchMayMatch: () => false },
  );
  for (const searchTitlesOnly of [false, true]) {
    for (const [search, matched] of [
      ["alpha beta", false],
      ["alpha\nbeta", false],
      ["alphaAbeta", false],
      ["CAFÉ σ", true],
      ["A\0B", true],
      ["group category", !searchTitlesOnly],
    ] as const) {
      params.opts = { search, searchTitlesOnly };
      expect(searchKeys(params), search).toEqual(matched ? [key] : []);
    }
  }
});

test("searched activity windows stop at expired rows without normalizing them", () => {
  const rows: [string, SessionEntry][] = [
    ["agent:main:new", { sessionId: "new", updatedAt: now, label: "needle" }],
    [
      "agent:main:expired",
      { sessionId: "expired", updatedAt: now - 60_001, label: "expired needle" },
    ],
  ];
  const { params } = searchFixture(rows, {
    opts: { search: "needle", activeMinutes: 1, sortBy: "activity" },
    entriesSorted: true,
  });
  using lower = vi.spyOn(searchCase, "foldSearchCase");
  const result = filterSessionEntries(params, { offset: 0, limit: 10, ownerLimit: 0 });
  expect(result.entries).toEqual([rows[0]]);
  expect(result.totalCount).toBe(1);
  expect(result.activityExpiresAt).toBe(now + 60_000);
  expect(lower.mock.calls.map(([text]) => text)).not.toContain("expired needle");
});

test("search reuses title text across presentation updates to the same selection revision", () => {
  const key = "agent:main:search";
  const initial = { sessionId: "search", updatedAt: now, label: "First title" };
  const rows: [string, SessionEntry][] = [[key, initial]];
  const { params, targets } = searchFixture(rows, { opts: { search: "first title" } });
  const revision = {};
  let target = { ...targets.get(key)!, selectionFactsRevision: revision };
  params.getTarget = () => target;
  expect(searchKeys(params)).toEqual([key]);

  const updated = { ...initial, outputTokens: 12 };
  rows[0] = [key, updated];
  target = { ...target, entry: updated };
  using lower = vi.spyOn(searchCase, "foldSearchCase");
  expect(searchKeys(params)).toEqual([key]);
  expect(lower.mock.calls).toEqual([["first title"]]);

  const renamed = { ...updated, label: "Second title" };
  rows[0] = [key, renamed];
  target = { ...target, entry: renamed, selectionFactsRevision: {} };
  expect(searchKeys(params)).toEqual([]);
  params.opts = { search: "second title" };
  expect(searchKeys(params)).toEqual([key]);
});

test("exact stored model references match without preparing row text", () => {
  const key = "agent:main:model";
  const { params } = searchFixture(
    [
      [
        key,
        { sessionId: "model", updatedAt: now, modelProvider: "fixture", model: "nested/model" },
      ],
    ],
    { opts: { search: "FIXTURE/NESTED/MODEL" }, modelSearchMayMatch: () => false },
  );
  using lower = vi.spyOn(searchCase, "foldSearchCase");
  expect(searchKeys(params)).toEqual([key]);
  expect(lower.mock.calls).toEqual([["FIXTURE/NESTED/MODEL"]]);

  params.opts = { search: "fixture/nested/model", searchTitlesOnly: true };
  expect(searchKeys(params)).toEqual([]);
});

test("idle search uses live activity without reading historical run state", () => {
  const key = "agent:main:work";
  const { params, rowContext } = searchFixture(
    [[key, { sessionId: "work", updatedAt: now, status: "failed" }]],
    { opts: { search: "idle" }, projectActiveRun: () => ({ active: false }) },
  );
  using readRun = vi.spyOn(rowContext.subagentRuns, "getSessionDisplayFacts");
  expect(searchKeys(params)).toEqual([key]);
  expect(readRun).not.toHaveBeenCalled();

  params.opts = { search: "failed" };
  expect(searchKeys(params)).toEqual([key]);
  expect(readRun).toHaveBeenCalledOnce();
});
