import type { AcpSessionRecord } from "acpx/runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inspectNativeModelCatalog } from "./harness-catalog.js";

const catalog = vi.hoisted(() => ({
  initial: ["big", "haiku"],
  persistInitial: true,
  current: "big",
  advertised: true,
  started: vi.fn<() => void>(),
  update: vi.fn<(ids: string[] | undefined) => Promise<void>>(),
  switched: vi.fn<(id: string) => void>(),
}));

beforeEach(() => {
  vi.useFakeTimers();
  catalog.initial = ["big", "haiku"];
  catalog.persistInitial = true;
  catalog.current = "big";
  catalog.advertised = true;
  catalog.started.mockReset();
  catalog.switched.mockClear();
});
afterEach(() => vi.useRealTimers());

const efforts: Record<string, [string, ...string[]] | undefined> = {
  big: undefined,
  haiku: ["high", "max", "default"],
  medium: ["off", "high"],
  "native-default": ["high", "off"],
};

const defaults: Record<string, string> = { haiku: "high", medium: "off", "native-default": "off" };

type ConfigOptions = NonNullable<NonNullable<AcpSessionRecord["acpx"]>["config_options"]>;

const configOptions = (model: string, ids = Object.keys(efforts)): ConfigOptions => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: ids.map((value) => ({
      value,
      name: value,
      _meta: catalog.advertised ? { thinking_levels: efforts[value] ?? ["off"] } : undefined,
    })),
  },
  ...(efforts[model]
    ? [
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select" as const,
          currentValue: defaults[model] ?? "off",
          options: efforts[model].map((value) => ({ value, name: value })),
        },
      ]
    : []),
];

vi.mock("acpx/runtime", () => ({
  createAcpRuntime: ({
    sessionStore,
  }: {
    sessionStore: {
      save: (record: Pick<AcpSessionRecord, "acpxRecordId" | "acpx">) => Promise<void>;
    };
  }) => {
    const record: Pick<AcpSessionRecord, "acpxRecordId" | "acpx"> = {
      acpxRecordId: "catalog",
      acpx: {
        available_models: catalog.initial,
        current_model_id: catalog.current,
        config_options: configOptions(catalog.current, catalog.initial),
      },
    };
    catalog.update.mockImplementation(async (ids) => {
      record.acpx!.available_models = ids;
      record.acpx!.config_options = ids ? configOptions(catalog.current, ids) : [];
      await sessionStore.save(record);
    });
    return {
      ensureSession: async () => {
        if (catalog.persistInitial) {
          await sessionStore.save(record);
        }
        catalog.started();
        return { sessionKey: "catalog", acpxRecordId: "catalog" };
      },
      getStatus: async () => ({
        models: {
          currentModelId: catalog.current,
          availableModels: record.acpx!.available_models!.map((modelId) => ({
            modelId,
            name: modelId,
          })),
        },
        details: { configOptions: record.acpx!.config_options },
      }),
      setConfigOption: async ({ value }: { value: string }) => {
        catalog.switched(value);
        return { configOptions: configOptions(value, record.acpx!.available_models) };
      },
      shutdown: async () => {},
    };
  },
}));

function startVibeInspection(
  onSnapshot?: Parameters<typeof inspectNativeModelCatalog>[3],
  model = "big",
) {
  catalog.initial = [model];
  catalog.current = model;
  const ready = createDeferred();
  catalog.started.mockImplementation(ready.resolve);
  const controller = new AbortController();
  const entries = inspectNativeModelCatalog(
    "vibe",
    { agentCommand: ["vibe-acp"], cwd: "/workspace", signal: controller.signal },
    createPluginRuntimeMock().agent.normalizeThinkingLevel,
    onSnapshot,
  );
  return { ready: ready.promise, entries, controller };
}

it("includes models advertised after Vibe opens its discovery session", async () => {
  const snapshots: Awaited<ReturnType<typeof inspectNativeModelCatalog>>[] = [];
  const { ready, entries } = startVibeInspection(async (rows) => {
    snapshots.push(rows);
  });
  const settled = vi.fn();
  void entries.then(settled);
  await ready;
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshots[0]).toMatchObject([{ id: "big", reasoning: false }]);
  await catalog.update(["big"]);
  await vi.advanceTimersByTimeAsync(1);
  await catalog.update(["big", "haiku"]);
  await vi.advanceTimersByTimeAsync(1);
  await catalog.update(["big", "haiku", "medium"]);
  expect(snapshots.at(-1)).toMatchObject([{ id: "big" }, { id: "haiku" }, { id: "medium" }]);
  expect(snapshots[0]).toMatchObject([{ id: "big", reasoning: false }]);
  expect(settled).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  expect(await entries).toMatchObject([
    { id: "big", reasoning: false },
    { id: "haiku", compat: { thinkingLevels: ["high", "max"] } },
    { id: "medium", compat: { thinkingLevels: ["off", "high"] } },
  ]);
  expect(catalog.switched).not.toHaveBeenCalled();
});

it("publishes fallback thinking capabilities before a native row becomes selectable", async () => {
  catalog.advertised = false;
  const snapshots: Awaited<ReturnType<typeof inspectNativeModelCatalog>>[] = [];
  const settled = vi.fn();
  const { ready, entries } = startVibeInspection(async (rows) => {
    snapshots.push(rows);
  }, "native-default");
  void entries.then(settled);
  await ready;
  await vi.advanceTimersByTimeAsync(0);
  const first = snapshots[0];
  const completedBeforeObservation = settled.mock.calls.length;
  await vi.runAllTimersAsync();
  await entries;
  expect(first).toMatchObject([
    {
      id: "native-default",
      reasoning: true,
      compat: { thinkingLevels: ["high", "off"], defaultThinkingLevel: "off" },
    },
  ]);
  expect(completedBeforeObservation).toBe(0);
  expect(catalog.switched).not.toHaveBeenCalled();
});

it("keeps the initial Vibe catalog when no update arrives within the discovery window", async () => {
  const { ready, entries } = startVibeInspection();
  await ready;
  await vi.runAllTimersAsync();
  expect(await entries).toMatchObject([{ id: "big" }]);
});

it("cancels Vibe discovery without waiting for a model update", async () => {
  const { ready, entries, controller } = startVibeInspection();
  const cancelled = new Error("catalog discovery cancelled");
  const rejected = expect(entries).rejects.toBe(cancelled);
  await ready;
  controller.abort(cancelled);
  await rejected;
});

it.each(["opencode", "vibe"])(
  "inspects every initially advertised model's thinking profile for %s",
  async (agent) => {
    catalog.initial = ["big", "haiku", "medium"];
    const loading = inspectNativeModelCatalog(
      agent,
      { agentCommand: [agent], cwd: "/workspace", signal: new AbortController().signal },
      createPluginRuntimeMock().agent.normalizeThinkingLevel,
    );
    await vi.runAllTimersAsync();
    const entries = await loading;
    expect(entries.map(({ id, reasoning, compat }) => ({ id, reasoning, compat }))).toEqual([
      {
        id: "big",
        reasoning: false,
        compat: agent === "vibe" ? { thinkingLevels: ["off"] } : undefined,
      },
      {
        id: "haiku",
        reasoning: true,
        compat: { thinkingLevels: ["high", "max"], defaultThinkingLevel: "high" },
      },
      {
        id: "medium",
        reasoning: true,
        compat: { thinkingLevels: ["off", "high"], defaultThinkingLevel: "off" },
      },
    ]);
    expect(catalog.switched.mock.calls).toEqual([["haiku"], ["medium"]]);
  },
);

it("falls back to inspected rows when no session record was saved", async () => {
  catalog.persistInitial = false;
  const { ready, entries } = startVibeInspection();
  await ready;
  await vi.runAllTimersAsync();
  expect(await entries).toMatchObject([{ id: "big", reasoning: false }]);
});

it("publishes an authoritative model-selector withdrawal without restoring initial rows", async () => {
  const onSnapshot = vi.fn(async () => {});
  const { ready, entries } = startVibeInspection(onSnapshot);
  await ready;
  await vi.advanceTimersByTimeAsync(0);
  await catalog.update(undefined);
  expect(onSnapshot).toHaveBeenLastCalledWith([]);
  await vi.runAllTimersAsync();
  expect(await entries).toEqual([]);
});

it("observation deadline rejects after an initial publication", async () => {
  const deadline = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const onSnapshot = vi.fn(async () => {});
  const { entries, ready, controller } = startVibeInspection(onSnapshot);
  const outcome = entries.then(
    () => ({ ok: true }),
    (error: unknown) => ({ ok: false, error }),
  );
  const timedOut = new DOMException("catalog deadline", "TimeoutError");
  try {
    await ready;
    await vi.advanceTimersByTimeAsync(0);
    expect(onSnapshot).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: "big" })]),
    );
    deadline.abort(timedOut);
    expect(controller.signal.aborted).toBe(false);
    expect(await outcome, "expired observation deadline must not report success").toEqual({
      ok: false,
      error: timedOut,
    });
  } finally {
    deadline.abort(timedOut);
    controller.abort();
    await outcome;
    timer.mockRestore();
  }
});
