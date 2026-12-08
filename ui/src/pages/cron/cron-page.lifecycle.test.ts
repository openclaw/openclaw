import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { AgentsListResult, CronJobsListResult } from "../../api/types.ts";
import { createAgentSelectionCapability } from "../../app/agent-selection.ts";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import { createAgentCapability } from "../../lib/agents/index.ts";
import { createChannelCapability } from "../../lib/channels/index.ts";
import { createInitialCronState, loadCronJobsPage } from "../../lib/cron/index.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { cleanupSolid } from "../../test-helpers/solid-cleanup.ts";
import {
  callsFor,
  text,
  fillInput,
  click,
  testId,
  expectCalls,
  waitForElement,
  inputValue,
} from "./cron-assertions.test-support.ts";
import {
  type CronTestPage,
  createContext,
  createGateway,
  createPage,
  createRequest,
  cronListResponse,
  operatorHello,
  waitForCronPage,
} from "./cron-page.test-support.tsx";
import { catalogModel, cronRpc, mountCronPage, emitEvent } from "./cron-rpc.test-support.ts";
import { createCronViewJob, createCronViewRun, cronRunsResponse } from "./view.test-support.ts";
import "./cron-page.tsx";

const cleanups: Array<() => unknown> = [];
const refreshMethods = ["cron.status", "cron.list"];
const schedulerStatus = (jobs = 0) => ({ enabled: true, triggersEnabled: true, jobs });

function deferred<T>(fallback: T) {
  const result = createDeferred<T>();
  cleanups.push(() => result.resolve(fallback));
  return result;
}

const gate = () => deferred<void>(undefined);

async function openDraft(page: CronTestPage, prompt: string) {
  click(page, testId("cron-new-task"));
  await import("./view-detail.tsx");
  await waitForElement(page, "fieldset.cron-editor");
  fillInput(page, "#cron-payload-text", prompt);
  await page.settle();
}

function heldRequest(
  respond: (method: string, pending: boolean) => unknown = createRequest(),
  methods = refreshMethods,
) {
  const held = gate();
  let holding = true;
  const request = vi.fn(async (method: string, _params?: unknown) => {
    const pending = holding;
    if (pending && methods.includes(method)) {
      await held.promise;
    }
    return respond(method, pending);
  });
  return {
    request,
    held,
    resume: () => {
      holding = false;
    },
  };
}

function modelClient(read: (params?: unknown) => unknown) {
  return createTestGatewayClient(cronRpc({ "models.list": read }));
}

function expectModels(page: CronTestPage, models: string[]) {
  return waitForCronPage(() => expect(page.cronCatalogModels).toEqual(models));
}

afterEach(async () => {
  cleanupSolid();
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([{ restartPending: true }, { suspensionPhase: "draining" as const }])(
  "pauses background reads during %j and catches up without replacing the draft",
  async (unavailable) => {
    vi.useFakeTimers();
    const request = cronRpc({
      "models.list": () => ({ models: [catalogModel("retained-model")] }),
    });
    const gateway = createGateway(createTestGatewayClient(request), true);
    gateway.emitSnapshot(unavailable);
    const context = createContext(gateway);
    const page = createPage(context);
    await page.settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).not.toHaveBeenCalled();
    gateway.emitSnapshot({ restartPending: false, suspensionPhase: "accepting" });
    await vi.advanceTimersByTimeAsync(0);
    expectCalls(request, refreshMethods, 1);
    const current = page.cron;
    current.cronCreateOpen = true;
    current.cronForm.name = "Unsaved automation";
    page.context = { ...context };
    page.refreshView();
    await vi.advanceTimersByTimeAsync(0);
    await page.settle();
    expect(callsFor(request, "models.list")).toHaveLength(1);
    expect(page.cronCatalogModels).toEqual(["fixture/retained-model"]);
    expect(page.cron).toBe(current);
    expect(current.cronForm.name).toBe("Unsaved automation");
    request.mockClear();
    gateway.emitSnapshot(unavailable);
    emitEvent(gateway, "cron");
    emitEvent(gateway, "config.changed");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(request).not.toHaveBeenCalled();
    gateway.emitSnapshot({ restartPending: false, suspensionPhase: "accepting" });
    await vi.advanceTimersByTimeAsync(0);
    // The paused config event invalidates the catalog; recovery refreshes it once.
    expectCalls(request, [...refreshMethods, "models.list"], 1);
    expect(page.cronCatalogModels).toEqual(["fixture/retained-model"]);
    expect(page.cron).toBe(current);
    expect(current).toMatchObject({
      cronCreateOpen: true,
      cronForm: { name: "Unsaved automation" },
    });
  },
);

it("keeps a saved model and reasoning level the catalog does not list", async () => {
  const job = createCronViewJob("legacy-model", {
    name: "Legacy model",
    configRevision: "legacy-definition",
    sessionTarget: "isolated",
    payload: {
      kind: "agentTurn",
      message: "Keep it",
      model: "legacy/old-model",
      thinking: "turbo",
    },
  });
  const request = cronRpc({
    "models.list": () => ({ models: [{ provider: "alpha", id: "current", name: "Current" }] }),
    "cron.get": () => job,
    "cron.update": () => job,
  });
  const { page } = mountCronPage(request);
  page.routeSearch = "?job=" + job.id;
  await page.settle();
  (await waitForElement(page, testId("cron-edit"))).click();
  await expectModels(page, ["alpha/current"]);
  // The catalog cannot say which levels an unlisted model takes, so only the model shows.
  await waitForCronPage(() =>
    expect(text(page, '[data-chat-model-select="true"]')).toBe("legacy/old-model"),
  );
  fillInput(page, "#cron-name", "Legacy model, renamed");
  await page.settle();
  page.querySelector<HTMLButtonElement>(testId("cron-submit"))!.click();
  await waitForCronPage(() => {
    expect(callsFor(request, "cron.update")[0]?.[1]).toMatchObject({
      patch: { payload: { model: "legacy/old-model", thinking: "turbo" } },
    });
  });
});

it("shows an unusual reasoning level beside the levels its model offers", async () => {
  const models = [
    {
      provider: "alpha",
      id: "deep",
      name: "Deep",
      thinkingLevels: [
        { id: "low", label: "low" },
        { id: "high", label: "high" },
      ],
    },
  ];
  const { page } = mountCronPage(cronRpc({ "models.list": () => ({ models }) }));
  await openDraft(page, "Think in turbo");
  await expectModels(page, ["alpha/deep"]);
  page.patchForm({ payloadModel: "alpha/deep", payloadThinking: "turbo" });
  await page.settle();
  await waitForCronPage(() => {
    expect(text(page, '[data-chat-model-select="true"]')).toBe("Deep");
    expect(text(page, '[data-chat-thinking-select="true"]')).toBe("Turbo");
  });
  expect(page.cron.cronForm.payloadThinking).toBe("turbo");
});

it("shows an empty failed catalog and clears it on recovery", async () => {
  let result = {
    models: [{ provider: "fixture", id: "obsolete", name: "Obsolete model" }],
    refreshFailed: false,
  };
  const { page, gateway } = mountCronPage(modelClient(() => result));
  await openDraft(page, "Keep this draft");
  await expectModels(page, ["fixture/obsolete"]);
  result = { models: [], refreshFailed: true };
  emitEvent(gateway, "chat.metadata.changed");
  await expectModels(page, []);
  expect(page.textContent).toContain("Models unavailable");
  result = { models: [], refreshFailed: false };
  emitEvent(gateway, "chat.metadata.changed");
  await waitForCronPage(() => expect(page.textContent).not.toContain("Models unavailable"));
});

it.each(["agent", "connection", "detach", "panel close"])(
  "rejects a pending catalog error after %s changes",
  async (change) => {
    const oldError = gate();
    const read = vi
      .fn()
      .mockReturnValueOnce({ models: [catalogModel("initial-model")] })
      .mockReturnValueOnce(oldError.promise)
      .mockReturnValue({ models: [catalogModel("current-model")] });
    const client = modelClient(read);
    const { page, gateway, context } = mountCronPage(client);
    await openDraft(page, "Keep current owner");
    await expectModels(page, ["fixture/initial-model"]);
    emitEvent(gateway, "config.changed");
    await waitForCronPage(() => expect(read).toHaveBeenCalledTimes(2));
    expect(page.cronCatalogModels).toEqual(["fixture/initial-model"]);
    if (change === "agent") {
      context.agentSelection.set("writer");
    } else if (change === "connection") {
      gateway.emitSnapshot({ phase: "reconnecting" });
      gateway.emitSnapshot({ phase: "connected" });
    } else if (change === "panel close") {
      page.closePanel();
    } else {
      page.remove();
    }
    const readsBeforeCompletion = read.mock.calls.length;
    oldError.reject(new Error("Retired catalog error"));
    await Promise.allSettled([oldError.promise]);
    if (change === "detach") {
      await page.settle();
      expect(page.isConnected).toBe(false);
      expect(page.childElementCount).toBe(0);
      expect(read).toHaveBeenCalledTimes(readsBeforeCompletion);
    } else {
      if (change === "agent" || change === "panel close") {
        await page.settle();
        expect(read).toHaveBeenCalledTimes(readsBeforeCompletion);
        expect(page.textContent).not.toContain("Retired catalog error");
        await openDraft(page, "Use the current owner");
      }
      await expectModels(page, ["fixture/current-model"]);
      await page.settle();
      expect(page.cronCatalogModels).toEqual(["fixture/current-model"]);
    }
    expect(page.textContent).not.toContain("Retired catalog error");
  },
);

it("scopes the model catalog to the draft agent and ignores the sidebar agent on team scope", async () => {
  const lateMain = deferred<{ models: ReturnType<typeof catalogModel>[] }>({ models: [] });
  const writer = deferred<{ models: ReturnType<typeof catalogModel>[] }>({ models: [] });
  const modelRequests: unknown[] = [];
  let mainReads = 0;
  const client = modelClient((params) => {
    modelRequests.push(params);
    const agentId = (params as { agentId?: string } | undefined)?.agentId;
    if (agentId === "writer") {
      return writer.promise;
    }
    mainReads += 1;
    return mainReads === 1 ? { models: [catalogModel("main-model")] } : lateMain.promise;
  });
  const gateway = createGateway(client, true);
  gateway.emitSnapshot({ assistantAgentId: "main" });
  const agentSelection = createAgentSelectionCapability(
    gateway,
    {
      state: {
        agentsList: makeBootRoster({ agents: [{ id: "main" }, { id: "writer" }] }),
      },
      subscribe: () => () => undefined,
    },
    undefined,
    {
      settings: { gatewayUrl: "", sidebarAgentsMode: "roster", sidebarPreTeamScope: undefined },
      patch: () => undefined,
      subscribe: () => () => undefined,
    },
  );
  const page = createPage(
    { ...createContext(gateway, null, "main"), agentSelection },
    { render: true },
  );
  cleanups.push(() => agentSelection.dispose());
  await openDraft(page, "Retain this draft");
  await expectModels(page, ["fixture/main-model"]);
  const cron = page.cron;
  emitEvent(gateway, "chat.metadata.changed");
  await waitForCronPage(() => expect(modelRequests).toHaveLength(2));
  agentSelection.set("writer");
  expect(agentSelection.state).toEqual({ selectedId: "writer", scopeId: null });
  await page.settle();
  expect(modelRequests).toHaveLength(2);
  expect(page.cronCatalogModels).toEqual(["fixture/main-model"]);
  page.patchForm({ agentId: "writer" });
  await waitForCronPage(() => expect(modelRequests).toHaveLength(3));
  expect(page.cron).toBe(cron);
  expect(page.cronCatalogModels).toEqual([]);
  expect(modelRequests).toEqual([
    { agentId: "main", view: "configured" },
    { agentId: "main", view: "configured" },
    { agentId: "writer", view: "configured" },
  ]);
  writer.resolve({ models: [catalogModel("writer-model")] });
  await expectModels(page, ["fixture/writer-model"]);
  lateMain.resolve({ models: [catalogModel("late-main-model")] });
  await lateMain.promise;
  await page.settle();
  expect(page.cronCatalogModels).toEqual(["fixture/writer-model"]);
});

it("applies run events to the complete job table without fetching the inventory again", async () => {
  const job = createCronViewJob("running-job", { state: { nextRunAtMs: 100 } });
  const other = createCronViewJob("other-job", { state: { nextRunAtMs: 200 } });
  const request = cronRpc({ "cron.list": () => cronListResponse(structuredClone([job, other])) });
  const { page, gateway } = mountCronPage(request);
  await waitForCronPage(() => expect(page.cron.cronJobs).toHaveLength(2));
  await page.settle();
  request.mockClear();
  emitEvent(gateway, "cron", {
    action: "started",
    jobId: job.id,
    job: {
      id: job.id,
      name: job.name,
      enabled: true,
      updatedAtMs: 1,
      state: { nextRunAtMs: 100, runningAtMs: 100 },
    },
  });
  await page.settle();
  expect(page.cron.cronJobs[0]?.state.runningAtMs).toBe(100);
  expect(callsFor(request, "cron.list"), "started event").toHaveLength(0);
  emitEvent(gateway, "cron", {
    action: "finished",
    jobId: job.id,
    status: "ok",
    durationMs: 10,
    job: {
      id: job.id,
      name: job.name,
      enabled: true,
      updatedAtMs: 2,
      state: { nextRunAtMs: 300, lastRunAtMs: 100, lastRunStatus: "ok" },
    },
  });
  await page.settle();
  expect(page.cron.cronJobs.map((entry) => entry.id)).toEqual([other.id, job.id]);
  expect(page.cron.cronJobs[1]?.state).toMatchObject({ lastRunStatus: "ok", lastDurationMs: 10 });
  expect(page.cron.cronJobs[1]?.state.runningAtMs).toBeUndefined();
  expect(callsFor(request, "cron.list")).toHaveLength(0);
});

it("keeps the periodic inventory recovery visible-only", async () => {
  vi.useFakeTimers();
  const visibility = controlVisibility();
  const request = createRequest();
  const { page } = mountCronPage(request, { render: false });
  await vi.advanceTimersByTimeAsync(0);
  request.mockClear();
  visibility("hidden");
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).not.toHaveBeenCalled();
  visibility("visible");
  await vi.advanceTimersByTimeAsync(0);
  request.mockClear();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(callsFor(request, "cron.list")).toHaveLength(1);
  page.remove();
});

it("coalesces an inventory invalidation burst into one trailing refresh of the current page", async () => {
  const freshJob = createCronViewJob("fresh-job", { configRevision: "fresh-config", state: {} });
  const freshRun = createCronViewRun({
    ts: 2,
    jobId: freshJob.id,
    summary: "Finished after the refresh started",
  });
  const { request, held, resume } = heldRequest(
    (method, stale) => {
      const replies: Record<string, unknown> = {
        "cron.status": schedulerStatus(stale ? 0 : 1),
        "cron.list": cronListResponse(stale ? [] : [freshJob]),
        "cron.runs": { entries: stale ? [] : [freshRun], total: stale ? 0 : 1, hasMore: false },
        "channels.status": { channelOrder: [], channels: {}, channelAccounts: {} },
      };
      return replies[method] ?? { models: [] };
    },
    [...refreshMethods, "cron.runs"],
  );
  const gateway = createGateway({ request } as unknown as GatewayBrowserClient, true);
  const channels = createChannelCapability(gateway);
  const context = { ...createContext(gateway), acquireChannels: () => channels };
  const page = createPage(context, { render: true });
  cleanups.push(() => channels.dispose());
  await page.settle();
  page.routeSearch = "?activity";
  await page.settle();
  emitEvent(gateway, "cron.inventory.changed", {}, 20);
  expectCalls(request, ["cron.status", "cron.runs", "cron.list"], 1);
  expect(callsFor(request, "channels.status")).toHaveLength(0);
  resume();
  held.resolve();
  await waitForCronPage(() => {
    expect(page.cron.cronStatus?.jobs).toBe(1);
    expect(page.cron.cronJobs).toEqual([freshJob]);
    expect(page.cron.cronRuns).toEqual([freshRun]);
  });
  expectCalls(request, ["cron.status", "cron.runs", "cron.list"], 2);
  expect(callsFor(request, "channels.status")).toHaveLength(0);
});

it.each(["disconnect", "reconnect", "agent scope", "gateway source", "unmount"])(
  "retires queued cron event refreshes on %s",
  async (change) => {
    const fallback = createRequest();
    const retired = cronRpc(
      {
        "cron.status": () => schedulerStatus(99),
        "cron.list": () => cronListResponse([createCronViewJob("retired-job")]),
        "cron.runs": () => cronRunsResponse([createCronViewRun({ ts: 99, jobId: "retired-job" })]),
      },
      fallback,
    );
    const { request, held, resume } = heldRequest((method, pending) =>
      pending ? retired(method) : fallback(method),
    );
    const { page, client, gateway, context } = mountCronPage(request, { render: false });
    await page.settle();
    emitEvent(gateway);
    resume();
    if (change === "disconnect" || change === "reconnect") {
      gateway.emitSnapshot({ phase: "stopped" });
      if (change === "reconnect") {
        gateway.emitSnapshot({ phase: "connected" });
      }
    } else if (change === "agent scope") {
      context.agentSelection.setScope("writer");
    } else if (change === "gateway source") {
      page.context = createContext(createGateway(client, true));
      page.refreshView();
    } else {
      page.remove();
    }
    await page.settle();
    expect(callsFor(request, "models.list")).toHaveLength(0);
    let expectedCalls = request.mock.calls.length;
    if (change === "agent scope") {
      const writerReads = () =>
        callsFor(request, "cron.list").filter(
          ([, params]) => asOptionalRecord(params)?.agentId === "writer",
        );
      // Only the writer's inventory may still be queued at this point.
      expectedCalls += 1 - writerReads().length;
      await waitForCronPage(() => expect(writerReads()).toHaveLength(1));
    }
    held.resolve();
    await settle();
    await page.settle();
    expect(request).toHaveBeenCalledTimes(expectedCalls);
    if (change === "unmount") {
      expect(page.isConnected).toBe(false);
      expect(page.childElementCount).toBe(0);
    } else {
      expect(page.cron.cronError).toBeNull();
      expect(page.cron.cronStatus?.jobs).not.toBe(99);
      expect(page.cron.cronJobs.some((job) => job.id === "retired-job")).toBe(false);
      expect(page.cron.cronRuns.some((run) => run.jobId === "retired-job")).toBe(false);
    }
  },
);

it("refreshes trigger authoring from scheduler status after reconnect", async () => {
  const status = schedulerStatus();
  const request = createRequest(status);
  const client = { request } as unknown as GatewayBrowserClient;
  const gateway = createGateway(client, true);
  const context = createContext(gateway);
  Object.assign(context.runtimeConfig.state, {
    configForm: { cron: { triggers: { enabled: true } } },
    configNeedsApply: true,
  });
  const page = createPage(context, { render: true });
  await waitForCronPage(() =>
    expect(page.cron.cronStatus).toMatchObject({ triggersEnabled: true }),
  );
  status.triggersEnabled = false;
  gateway.emitSnapshot({ phase: "stopped" });
  expect(page.cron.cronStatus).toMatchObject({ enabled: true, jobs: 0 });
  gateway.emitSnapshot({ phase: "connected" });
  await waitForCronPage(() =>
    expect(page.cron.cronStatus).toMatchObject({ triggersEnabled: false }),
  );
  expect(callsFor(request, "cron.status")).toHaveLength(2);
  click(page, testId("cron-new-task"));
  await waitForElement(page, "fieldset.cron-editor");
  const triggerToggle = Array.from(page.querySelectorAll(".settings-toggle")).find((toggle) =>
    toggle.textContent?.includes("Check a condition first"),
  );
  expect(triggerToggle).toBeUndefined();
  expect(page.textContent).toContain("turned off for this Gateway (cron.triggers.enabled)");
});

it("replaces an in-flight inventory read when the connected profile hydrates", async () => {
  const earlier = deferred<CronJobsListResult>(cronListResponse([]));
  const currentJob = createCronViewJob("current-profile-job");
  const fallback = createRequest();
  let reads = 0;
  const client = createTestGatewayClient((method) => {
    if (method === "cron.list") {
      reads += 1;
      return reads === 1 ? earlier.promise : cronListResponse([currentJob]);
    }
    return fallback(method);
  });
  const gateway = createGateway(client, true);
  gateway.emitSnapshot({
    hello: {
      ...operatorHello(["operator.admin"]),
      features: { events: ["cron.inventory.changed"] },
    },
    selfUser: undefined,
  });
  const page = createPage(createContext(gateway));
  await waitForCronPage(() => expect(reads).toBe(1));
  const state = page.cron;
  state.cronForm.name = "Retained draft";

  gateway.emitSnapshot({
    selfUser: { id: "hydrated-profile", identity: { type: "profile", id: "hydrated-profile" } },
  });
  earlier.resolve(cronListResponse([createCronViewJob("retired-profile-job")]));
  await waitForCronPage(() => {
    expect(page.cron.cronJobs.map((job) => job.id)).toEqual(["current-profile-job"]);
    expect(page.cron.cronJobsError).toBeNull();
  });
  expect(page.cron).toBe(state);
  expect(state.cronForm.name).toBe("Retained draft");
});

it.each([false, true])(
  "does not retain another scope's inventory after refresh failure (loaded=%s)",
  async (loaded) => {
    const earlier = deferred<CronJobsListResult>(cronListResponse([]));
    const current = deferred<CronJobsListResult>(cronListResponse([]));
    const currentRequested = gate();
    let reads = 0;
    const client = createTestGatewayClient(() => {
      if (++reads === 1) {
        return earlier.promise;
      }
      currentRequested.resolve();
      return current.promise;
    });
    const state = createInitialCronState({ client, connected: true });
    const loading = loadCronJobsPage(state);
    let refreshing: Promise<void> | undefined;
    const olderPage = cronListResponse([
      createCronViewJob("other-agent-job", { agentId: "other" }),
    ]);
    try {
      if (loaded) {
        earlier.resolve(olderPage);
        await loading;
      }
      state.cronAgentId = "main";
      refreshing = loadCronJobsPage(state);
      earlier.resolve(olderPage);
      await currentRequested.promise;
      expect(state.cronJobs).toEqual([]);
      current.reject(new Error("Current scope unavailable"));
      await Promise.all([loading, refreshing]);
      expect(state.cronJobs).toEqual([]);
      expect(state.cronJobsError).toBe("Current scope unavailable");
    } finally {
      earlier.resolve(cronListResponse([]));
      current.resolve(cronListResponse([]));
      await Promise.all([loading, refreshing]);
    }
  },
);

it.each(["hello", "roster after same-scope intent", "roster after editor opens"])(
  "opens the linked editor when %s supplies the initial agent scope after mount",
  async (publication) => {
    const job = createCronViewJob("linked-job", { name: "Linked automation" });
    const roster = createDeferred<AgentsListResult>();
    const lookup = deferred(job);
    const fallback = createRequest();
    const unavailableCatalog = publication === "roster after editor opens";
    let modelReads = 0;
    const client = createTestGatewayClient((method, params) => {
      if (method === "agents.list") {
        return roster.promise;
      }
      if (method === "cron.get") {
        return lookup.promise;
      }
      if (method === "models.list") {
        modelReads += 1;
        if (unavailableCatalog) {
          expect(asOptionalRecord(params)?.agentId).toBe("main");
          throw new Error("Current agent catalog unavailable");
        }
      }
      return fallback(method);
    });
    const gateway = createGateway(client, false);
    const agents = createAgentCapability(gateway);
    const agentSelection = createAgentSelectionCapability(gateway, agents);
    const context = createContext(gateway);
    const channels = context.acquireChannels(createChannelCapability);
    const page = createPage({ ...context, agents, agentSelection }, { render: true });
    page.routeSearch = `?job=${job.id}`;
    const agentList: AgentsListResult = {
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [{ id: "main" }],
    };
    const edited = publication === "roster after same-scope intent" || unavailableCatalog;
    // The link opens the automation's history; its settings open from Edit.
    const openSettings = async () => {
      (await waitForElement(page, testId("cron-edit"))).click();
      await page.settle();
    };
    try {
      await page.settle();
      expect(agentSelection.state.scopeId).toBeNull();
      gateway.emitSnapshot({
        phase: "connected",
        hello: operatorHello(["operator.admin"]),
        assistantAgentId: unavailableCatalog ? "previous" : publication === "hello" ? "main" : null,
      });
      await page.settle();
      if (edited) {
        lookup.resolve(job);
        await openSettings();
        await waitForElement(page, "#cron-name");
        await page.settle();
        expect(modelReads).toBe(0);
        expect(page.cronCatalogModels).toEqual([]);
        expect(channels.refresh).toHaveBeenCalled();
        fillInput(page, "#cron-name", "Unsaved name");
        await page.settle();
        if (publication === "roster after same-scope intent") {
          agentSelection.setScope(null);
        }
      }
      roster.resolve(agentList);
      await agents.ensureList();
      expect(agentSelection.state.scopeId).toBe("main");
      lookup.resolve(job);
      if (!edited) {
        await openSettings();
      }
      if (unavailableCatalog) {
        await waitForCronPage(() =>
          expect(page.textContent).toContain("Current agent catalog unavailable"),
        );
        expect(page.cronCatalogModels).toEqual([]);
      }
      await waitForCronPage(() => {
        expect(text(page, ".cron-detail-title")).toBe("Edit automation");
        expect(page.querySelector("details.cron-advanced > summary")).not.toBeNull();
        expect(inputValue(page, "#cron-name")).toBe(edited ? "Unsaved name" : job.name);
      });
      await waitForCronPage(() => expect(modelReads).toBe(1));
    } finally {
      page.remove();
      agentSelection.dispose();
      agents.dispose();
      roster.resolve(agentList);
      lookup.resolve(job);
    }
  },
);

it("refreshes off-page condition activity without replacing unsaved settings", async () => {
  const selected = createCronViewJob("selected-runtime", {
    name: "Saved automation",
    configRevision: "saved-definition",
    trigger: { script: "return true" },
    state: { triggerEvalCount: 1, nextRunAtMs: Date.now() + 60_000 },
  });
  const pending = deferred(selected);
  const trailing = deferred(selected);
  let reads = 0;
  const request = cronRpc({
    "cron.get": (params) => {
      expect(params).toEqual({ id: selected.id });
      reads += 1;
      return reads === 1 ? selected : reads === 2 ? pending.promise : trailing.promise;
    },
  });
  const { page, gateway } = mountCronPage(request);
  page.routeSearch = `?job=${selected.id}`;
  const previousHeader = (await waitForElement(page, ".cron-detail-meta")).textContent;
  (await waitForElement(page, testId("cron-edit"))).click();
  await waitForElement(page, "#cron-name");
  fillInput(page, "#cron-name", "Unsaved automation");
  await page.settle();
  const definition = page.cron.cronEditingJob;
  const draft = page.cron.cronForm;
  emitEvent(gateway, "cron", { jobId: selected.id, action: "finished" }, 2);
  pending.resolve({
    ...selected,
    name: "Remote definition",
    configRevision: "remote-definition",
    state: { triggerEvalCount: 7, nextRunAtMs: Date.now() + 86_400_000 },
  });
  trailing.resolve({ ...selected, state: { triggerEvalCount: 9 } });
  await waitForCronPage(() => {
    expect(page.cron.cronEditingJob?.state?.triggerEvalCount).toBe(9);
  });
  expect(reads).toBe(3);
  expect(page.cron.cronJobs).toEqual([]);
  expect(page.cron.cronEditingJob).toBe(definition);
  expect(page.cron.cronEditingJob?.configRevision).toBe("saved-definition");
  expect(text(page, ".cron-detail-title")).toBe("Edit automation");
  expect(page.cron.cronForm).toBe(draft);
  expect(inputValue(page, "#cron-name")).toBe("Unsaved automation");
  // Leaving the settings shows the refreshed runtime facts in the header and history.
  page.querySelector<HTMLElement>(testId("cron-cancel"))!.click();
  await waitForCronPage(() => expect(text(page, ".cron-condition-activity__metric dd")).toBe("9"));
  expect(text(page, ".cron-detail-meta")).not.toBe(previousHeader);
});

function controlVisibility(initial: DocumentVisibilityState = "visible") {
  let value = initial;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => value);
  return (next: DocumentVisibilityState) => {
    value = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
}

function settle() {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

it("defers a hidden mount and reconnect, then catches up once with the current scope", async () => {
  const visibility = controlVisibility("hidden");
  const request = createRequest();
  const { page, gateway, context } = mountCronPage(request, { render: false });
  await page.settle();
  gateway.emitSnapshot({ phase: "stopped" });
  context.agentSelection.setScope("writer");
  gateway.emitSnapshot({ phase: "connected" });
  emitEvent(gateway, "cron.inventory.changed", {}, 20);
  await settle();
  expect(request.mock.calls.filter(([method]) => refreshMethods.includes(method))).toEqual([]);
  expect(context.acquireChannels(createChannelCapability).refresh).not.toHaveBeenCalled();
  visibility("visible");
  globalThis.dispatchEvent(new Event("focus"));
  await waitForCronPage(() => {
    expect(page.cron.cronStatus).not.toBeNull();
    expect(page.cron.cronJobsSnapshotRevision).not.toBeNull();
  });
  await settle();
  expectCalls(request, refreshMethods, 1);
  expect(callsFor(request, "cron.list")[0]?.[1]).toMatchObject({ agentId: "writer" });
  expect(context.acquireChannels(createChannelCapability).refresh).not.toHaveBeenCalled();
  page.remove();
  request.mockClear();
  visibility("hidden");
  visibility("visible");
  expect(request).not.toHaveBeenCalled();
});

it.each([true, false])(
  "keeps a queued burst paused when its reads finish while hidden=%s",
  async (finishHidden) => {
    const visibility = controlVisibility();
    const { request, held, resume } = heldRequest();
    const { page, gateway } = mountCronPage(request, { render: false });
    await page.settle();
    const current = page.cron;
    current.cronJobsQuery = "keep my filter";
    current.cronCreateOpen = true;
    current.cronForm.name = "Unsaved automation";
    emitEvent(gateway, "cron.inventory.changed", {}, 20);
    visibility("hidden");
    current.cronRunsQuery = "keep my history filter";
    resume();
    if (finishHidden) {
      held.resolve();
      await settle();
    }
    expectCalls(request, refreshMethods, 1);
    visibility("visible");
    globalThis.dispatchEvent(new Event("focus"));
    held.resolve();
    await waitForCronPage(() => expect(page.cron.cronLoading).toBe(false));
    await settle();
    expectCalls(request, refreshMethods, 2);
    expect(page.cron).toBe(current);
    expect(current).toMatchObject({
      cronCreateOpen: true,
      cronForm: { name: "Unsaved automation" },
    });
    expect(request.mock.calls.findLast(([method]) => method === "cron.list")?.[1]).toMatchObject({
      query: "keep my filter",
    });
    expect(callsFor(request, "cron.runs")).toHaveLength(0);
  },
);

it("rebinds hidden catch-up to the replacement Gateway", async () => {
  const visibility = controlVisibility();
  const { request: oldRequest, held } = heldRequest();
  const { gateway: oldGateway, page } = mountCronPage(oldRequest, { render: false });
  await page.settle();
  emitEvent(oldGateway);
  visibility("hidden");
  const request = createRequest();
  const gateway = createGateway({ request } as unknown as GatewayBrowserClient, true);
  page.context = createContext(gateway, "writer");
  page.refreshView();
  await page.settle();
  held.resolve();
  await settle();
  expect(request).not.toHaveBeenCalled();
  expectCalls(oldRequest, refreshMethods, 1);
  oldRequest.mockClear();
  visibility("visible");
  globalThis.dispatchEvent(new Event("focus"));
  emitEvent(oldGateway);
  await settle();
  expectCalls(request, refreshMethods, 1);
  expect(oldRequest).not.toHaveBeenCalled();
  expect(callsFor(request, "cron.list")[0]?.[1]).toMatchObject({ agentId: "writer" });
});
