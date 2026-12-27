import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate as setImmediatePromise } from "node:timers/promises";
import { asOptionalRecord, expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type WebSocket from "ws";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { createCronTool } from "../agents/tools/cron-tool.js";
import * as routedReplies from "../auto-reply/reply/route-reply.js";
import { resetConfigRuntimeState } from "../config/config.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import * as deliveryPreview from "../cron/delivery-preview.js";
import type * as CronDelivery from "../cron/delivery.js";
import { readCronRunRecordsForTests } from "../cron/run-history.test-support.js";
import { loadCronStore } from "../cron/store.js";
import { resolveCronJobsStorePathFromConfigAsync } from "../cron/store/paths.js";
import type { CronJobCreate } from "../cron/types.js";
import type { GuardedFetchOptions } from "../infra/net/fetch-guard.js";
import { peekSystemEvents } from "../infra/system-events.js";
import { getGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { getGatewayProcessInstanceId } from "./process-instance.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import type { GatewayCronState } from "./server-cron-contract.js";
import {
  cleanupCronTestRun,
  expectEnqueuedRunPayload,
  installCronSystemEventConsumer,
  makeCronJob,
  runCronJobAndWaitForFailureAlert,
  runCronJobAndWaitForFinished,
  waitForCronEvent,
} from "./server-cron.events.test-support.js";
import { installCronRepairTurn } from "./server.cron-repair-turn.test-support.js";
import { registerCronRepairCases } from "./server.cron-repair.cases.js";
import {
  expectCronJobIdFromResponse,
  expectCronRows as rows,
} from "./server.cron.assertions.test-support.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import { sharingPolicyClient } from "./session-sharing.test-utils.js";
import {
  connectOk,
  cronIsolatedRun,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  rpcReq,
  startServerWithClient,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import { gatewayReplyMock } from "./test-helpers.runtime-state.js";

// mock-isolation: Synthetic model only; repair turns keep real session-event admission.
vi.mock("../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));

const fetchWithSsrFGuardMock = vi.hoisted(() =>
  vi.fn(async (params: GuardedFetchOptions) => ({
    response: new Response("ok", { status: 200 }),
    finalUrl: params.url,
    release: async () => {},
  })),
);

const sendCronAnnouncePayloadStrictMock = vi.hoisted(() =>
  vi.fn<typeof CronDelivery.sendCronAnnouncePayloadStrict>(async ({ payload }) => ({
    status: "sent",
    payloads: Array.isArray(payload) ? payload : [payload],
  })),
);

// mock-isolation: Record webhook delivery without issuing real network requests.
vi.mock("../infra/net/fetch-guard.js", () => ({ fetchWithSsrFGuard: fetchWithSsrFGuardMock }));

vi.mock("../cron/delivery.js", async () => {
  const actual = await vi.importActual<typeof CronDelivery>("../cron/delivery.js");
  return { ...actual, sendCronAnnouncePayloadStrict: sendCronAnnouncePayloadStrictMock };
});

// Each case starts its own Gateway. Reusing its database path could pair a
// previous case's still-open SQLite sidecars with a new state database.
installGatewayTestHooks();
let cronSuiteTempRoot: string;
let cronSuiteCaseId = 0;
let caseDir: string;

async function rmTempDir(dir: string) {
  for (let i = 0; i < 100; i += 1) {
    try {
      await fs.rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "ENOTEMPTY" || code === "EBUSY" || code === "EPERM" || code === "EACCES") {
        await setImmediatePromise();
        continue;
      }
      throw err;
    }
  }
  await fs.rm(dir, { recursive: true, force: true });
}

let activeCronRun: Parameters<typeof cleanupCronTestRun>[0] | undefined;
let disposeCronEventConsumer: (() => void) | undefined;
let disposeSessionProjection: (() => void) | undefined;

async function startCronClient() {
  const { server, ws } = await startServerWithClient();
  Object.assign(expectDefined(activeCronRun, "cron setup"), { server, ws });
  await connectOk(ws);
  return {
    ws,
    request: (method: string, params: Record<string, unknown>, timeoutMs?: number) =>
      rpcReq(ws, method, params, timeoutMs),
    add: (name: string, options: Omit<Parameters<typeof addWebhookCronJob>[0], "ws" | "name">) =>
      addWebhookCronJob({ ws, name, ...options }),
    waitForJob: (jobId: string, action = "finished") =>
      waitForCronEvent(ws, (event) => event?.jobId === jobId && event?.action === action),
    run: (jobId: string) => runCronJobAndWaitForFinished(ws, jobId),
  };
}

async function setupCronTestRun() {
  const prevSkipCron = process.env.OPENCLAW_SKIP_CRON;
  activeCronRun = { prevSkipCron };
  process.env.OPENCLAW_SKIP_CRON = "0";
  const dir = path.join(cronSuiteTempRoot, `case-${cronSuiteCaseId++}`);
  const storePath = path.join(dir, "cron", "jobs.json");
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  testState.cronStorePath = storePath;
  testState.sessionConfig = undefined;
  testState.cronEnabled = false;
  testState.cronTriggersEnabled = undefined;
  caseDir = dir;
}

type DirectCronState = GatewayCronState & {
  context: ReturnType<typeof createDirectChatContext>;
  prepareSessionReads: (...agentIds: string[]) => Promise<void>;
  request: (method: string, params: Record<string, unknown>) => Promise<DirectCronResponse>;
  addJob: (name: string, overrides?: Partial<CronJobCreate>) => Promise<DirectCronResponse>;
};

type CronBroadcast = (event: string, payload: unknown) => void;

type DirectCronError = { code?: string; message?: string; details?: unknown };
type DirectCronResponse = { ok: boolean; payload?: unknown; error?: DirectCronError };

async function createDirectCronState(params?: { broadcast?: CronBroadcast }) {
  resetConfigRuntimeState();
  const [{ getRuntimeConfig: getConfig }, { buildGatewayCronService }] = await Promise.all([
    import("../config/config.js"),
    import("./server-cron.js"),
  ]);
  const cfg = getConfig();
  const storePath = await resolveCronJobsStorePathFromConfigAsync(cfg);
  const context = createDirectChatContext({ getRuntimeConfig: getConfig });
  const cronState: DirectCronState = {
    ...buildGatewayCronService({
      scheduler: createTestGatewayScheduler({
        ...createGatewaySchedulerClock().clock,
        now: () => Date.now(),
      }),
      cfg,
      storePath,
      deps: {} as never,
      broadcast: params?.broadcast ?? vi.fn(),
    }),
    context,
    prepareSessionReads: async (...agentIds) => {
      for (const agentId of agentIds.length ? agentIds : ["main"]) {
        await upsertSessionEntryCore(
          { agentId, sessionKey: `agent:${agentId}:main` },
          { sessionId: `cron-${agentId}-main`, updatedAt: 1, visibility: "shared" },
        );
      }
      const projection = await createSessionRowProjection({ cfg, getConfig, context });
      bindSessionRowProjection(context, () => projection);
      disposeSessionProjection = projection.dispose;
    },
    request: (method, requestParams) => directCronReq(cronState, method, requestParams),
    addJob: (name, overrides) => directCronReq(cronState, "cron.add", makeCronJob(name, overrides)),
  };
  Object.assign(context, {
    trackExecution: trackAsyncWork,
    cron: cronState.cron,
    cronStorePath: storePath,
  });
  expectDefined(activeCronRun, "cron setup").cronState = cronState;
  return cronState;
}

function createCronEventCollector(signal: AbortSignal) {
  const events: Record<string, unknown>[] = [];
  const waiters = new Set<(payload: Record<string, unknown>) => void>();
  return {
    broadcast: (event: string, payload: unknown) => {
      const record = asOptionalRecord(payload);
      if (event !== "cron" || !record) {
        return;
      }
      events.push(record);
      for (const notify of waiters) {
        notify(record);
      }
    },
    async wait(check: (payload: Record<string, unknown>) => boolean) {
      const existing = events.find(check);
      if (existing) {
        return existing;
      }
      const result = createDeferred<Record<string, unknown>>();
      const notify = (payload: Record<string, unknown>) =>
        check(payload) ? result.resolve(payload) : undefined;
      waiters.add(notify);
      try {
        return await withinTest(result.promise, signal);
      } finally {
        waiters.delete(notify);
      }
    },
  };
}

async function directCronReq(
  cronState: DirectCronState,
  method: string,
  params: Record<string, unknown>,
  client: ReturnType<typeof sharingPolicyClient> | null = null,
): Promise<DirectCronResponse> {
  const { cronHandlers } = await import("./server-methods/cron.js");
  let result: DirectCronResponse | undefined;
  const respond = (ok: boolean, payload?: unknown, error?: DirectCronResponse["error"]) => {
    result = { ok, payload, error };
  };
  try {
    const handler = expectDefined(cronHandlers[method], "cronHandlers[method] test invariant");
    await handler({
      req: {} as never,
      params,
      respond,
      context: cronState.context,
      client,
      isWebchatConnect: () => false,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    respond(false, undefined, { code: "unavailable", message });
  }
  return expectDefined(result, `${method} did not respond`);
}

async function addWebhookCronJob(params: {
  ws: WebSocket;
  name: string;
  sessionTarget?: "main" | "isolated";
  payloadText?: string;
  delivery: Record<string, unknown>;
  failureAlert?: Record<string, unknown>;
}) {
  const { ws, name, sessionTarget = "main", payloadText, delivery, failureAlert } = params;
  const response = await rpcReq(ws, "cron.add", {
    ...makeCronJob(name, {
      sessionTarget,
      payload:
        sessionTarget === "isolated"
          ? { kind: "agentTurn", message: payloadText ?? "test" }
          : { kind: "systemEvent", text: payloadText ?? "send webhook" },
    }),
    delivery,
    ...(failureAlert ? { failureAlert } : {}),
  });
  return expectCronJobIdFromResponse(response);
}

function expectWebhook(index: number, url: string, jobId: string, summary: string) {
  const call = getWebhookCall(index);
  expect(call).toMatchObject({ url, method: "POST" });
  expect(call.headers.get("Authorization")).toBe("Bearer cron-webhook-token");
  expect(call.body).toMatchObject({ action: "finished", jobId, summary });
  return call;
}

async function writeCronConfig(config: unknown) {
  const configPath = expectDefined(process.env.OPENCLAW_CONFIG_PATH, "cron config path");
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, JSON.stringify(config, null, 2), "utf-8");
  resetConfigRuntimeState();
}

function getWebhookCall(index: number) {
  const [request] = expectDefined(fetchWithSsrFGuardMock.mock.calls[index], "webhook call");
  const rawBody = request.init?.body;
  if (typeof rawBody !== "string") {
    throw new Error("expected a JSON webhook body");
  }
  return {
    url: request.url,
    method: request.init?.method,
    headers: new Headers(request.init?.headers),
    body: JSON.parse(rawBody) as Record<string, unknown>,
  };
}

function holdIsolatedRun() {
  const entered = createDeferred();
  const result = createDeferred<{ status: "ok"; summary: string }>();
  cronIsolatedRun.mockImplementationOnce(() => {
    entered.resolve();
    return result.promise;
  });
  return {
    entered: entered.promise,
    finish: (summary: string) => result.resolve({ status: "ok", summary }),
  };
}

describe("gateway server cron", () => {
  beforeAll(async () => {
    cronSuiteTempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gw-cron-suite-"));
    await Promise.all([import("./server-cron.js"), import("./server-methods/cron.js")]);
  });

  afterAll(() => rmTempDir(cronSuiteTempRoot));

  afterEach(async () => {
    const run = activeCronRun;
    activeCronRun = undefined;
    try {
      if (run) {
        await cleanupCronTestRun(run);
      }
    } finally {
      disposeCronEventConsumer?.();
      disposeCronEventConsumer = undefined;
      disposeSessionProjection?.();
      disposeSessionProjection = undefined;
    }
    testState.sessionStorePath = undefined;
    testState.sessionConfig = undefined;
    resetConfigRuntimeState();
  });

  beforeEach(async () => {
    vi.useRealTimers();
    sendCronAnnouncePayloadStrictMock.mockClear();
    await setupCronTestRun();
  });

  test("accepts a deferred event for the first main conversation", async () => {
    testState.cronEnabled = true;
    testState.sessionStorePath = path.join(caseDir, "sessions.json");
    const { request } = await startCronClient();
    await request("cron.add", makeCronJob("First reminder"));
    const wake = (text: string) => request("wake", { mode: "next-heartbeat", text });
    expect((await wake("x".repeat(2001))).error?.message).toContain("prompt limit");
    const savedNotice = openOpenClawStateDatabase().db.prepare(
      "SELECT 1 FROM plugin_state_entries WHERE plugin_id = 'core:cron-deferred-notices' AND json_extract(value_json, '$.text') = ?",
    );
    const writer =
      await import("../config/sessions/session-accessor.sqlite-replacement-projection.js");
    const reader = await import("../config/sessions/session-entry-read-runtime.js");
    using readback = vi.spyOn(reader, "readSessionEntryReadOnlyInWorker");
    const write = writer.applySessionEntryCreationReplacement;
    using writes = vi.spyOn(writer, "applySessionEntryCreationReplacement");
    for (const canRead of [true, false]) {
      writes.mockImplementationOnce(async () => {
        expect(savedNotice.get("No destination")).toBeDefined();
        if (!canRead) {
          readback.mockRejectedValueOnce(new Error("session readback failed"));
        }
        throw new Error("session write refused");
      });
      expect((await wake("No destination")).error?.message).toContain(
        canRead ? "session write refused" : "session readback failed",
      );
      expect(Boolean(savedNotice.get("No destination"))).toBe(!canRead);
      expect(peekSystemEvents("agent:main:main")).not.toContain("No destination");
    }
    writes.mockImplementationOnce(async (params) => {
      await write(params);
      throw new Error("session commit result lost");
    });
    expect(
      (await request("sessions.resolve", { key: "main", allowMissing: true })).payload,
    ).toEqual({ ok: false });
    expect((await wake("Deploy finished")).payload).toEqual({ ok: true });
    expect(writes).toHaveBeenCalledTimes(3);
    expect(savedNotice.get("No destination")).toBeUndefined();
    expect(savedNotice.get("Deploy finished")).toBeDefined();
    expect((await request("sessions.resolve", { key: "main" })).payload).toMatchObject({
      key: "agent:main:main",
    });
  });

  test("saves one job after correcting a rejected schedule in its original plan", async ({
    onTestFinished,
  }) => {
    const { ws } = await startCronClient();
    vi.stubEnv("OPENCLAW_GATEWAY_URL", ws.url);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const tool = createCronTool({ requireCreationPlan: true });
    const job = makeCronJob("Planned reminder", {
      schedule: { kind: "at", at: new Date(Date.now() + 86_400_000).toISOString() },
    });
    await tool.execute("plan", { action: "plan", names: [job.name] });
    const add = (schedule: unknown) =>
      tool.execute("add", { action: "add", job: { ...job, schedule } });
    await expect(add({ date: "tomorrow", time: "09:00" })).rejects.toMatchObject({
      gatewayCode: "INVALID_REQUEST",
    });
    await expect(add({ kind: "at", at: "not-a-time" })).rejects.toMatchObject({
      gatewayCode: "INVALID_REQUEST",
    });
    await expect(add({ kind: "cron", expr: "0 0 30 2 *" })).rejects.toThrow(/no upcoming run time/);
    const saved = await add(job.schedule);
    expect(saved.details).toMatchObject({ automationCreation: { status: "created" } });
    await expect(add(job.schedule)).rejects.toThrow(/unused position/);
    expect(
      (await loadCronStore(expectDefined(testState.cronStorePath, "cron store"))).jobs,
    ).toEqual([
      expect.objectContaining({ name: job.name, schedule: job.schedule, payload: job.payload }),
    ]);
  });

  test("broadcasts cron attention state without repeating job definitions", async () => {
    const { ws, request, run } = await startCronClient();
    disposeCronEventConsumer = await installCronSystemEventConsumer();
    const text = "Synthetic scheduled inspection. ".repeat(512).trim();
    const addedEvent = waitForCronEvent(ws, (event) => event?.action === "added");
    const response = await request(
      "cron.add",
      makeCronJob("compact cron event", { payload: { kind: "systemEvent", text } }),
    );
    const jobId = expectCronJobIdFromResponse(response);
    const added = await addedEvent;
    expect(added).toMatchObject({
      action: "added",
      jobId,
      job: {
        id: jobId,
        name: "compact cron event",
        enabled: true,
        updatedAtMs: expect.any(Number),
        state: { nextRunAtMs: expect.any(Number) },
      },
    });
    expect(added?.job).not.toHaveProperty("payload");
    expect(added?.job).not.toHaveProperty("schedule");
    expect(Buffer.byteLength(JSON.stringify(added))).toBeLessThan(1_024);
    const current = await request("cron.get", { id: jobId });
    expect(current.payload).toMatchObject({ payload: { kind: "systemEvent", text } });

    const finished = await run(jobId);
    expect(finished).toMatchObject({
      jobId,
      action: "finished",
      status: "ok",
      job: { id: jobId, state: { lastRunStatus: "ok", lastRunAtMs: expect.any(Number) } },
    });
    expect(finished?.job).not.toHaveProperty("payload");
    expect(finished?.job).not.toHaveProperty("schedule");
    expect(finished).not.toHaveProperty("summary");
    expect(Buffer.byteLength(JSON.stringify(finished))).toBeLessThan(1_024);

    const removedEvent = waitForCronEvent(
      ws,
      (event) => event?.action === "removed" && event.jobId === jobId,
    );
    expect((await request("cron.remove", { id: jobId })).ok).toBe(true);
    const removed = await removedEvent;
    expect(removed?.job).toMatchObject({ id: jobId, name: "compact cron event" });
    expect(removed?.job).not.toHaveProperty("payload");
  });

  test("does not persist cron.add when the delivery preview cannot be resolved", async () => {
    testState.sessionStorePath = path.join(caseDir, "invalid.sqlite");
    await fs.writeFile(testState.sessionStorePath, "not a SQLite database");
    const cronState = await createDirectCronState();
    using preview = vi.spyOn(deliveryPreview, "resolveCronDeliveryPreview");

    const response = await cronState.request("cron.add", {
      name: "preview failure",
      schedule: { kind: "every", everyMs: 60_000 },
      payload: { kind: "agentTurn", message: "check status" },
    });

    expect(response.ok).toBe(false);
    await expect(preview.mock.results[0]?.value).rejects.toThrow("not a database");
    expect(await cronState.cron.list({ includeDisabled: true })).toHaveLength(0);
  });

  test("atomically rejects stale config revisions without conflicting on runtime state", async () => {
    const cronState = await createDirectCronState();
    const unprepared = await cronState.request("cron.list", {});
    expect(unprepared.ok).toBe(false);
    expect(unprepared.error?.message).toBe(
      "Session projection is unavailable before Gateway startup completes",
    );
    await cronState.prepareSessionReads();

    const added = await cronState.addJob("revision protected", {
      payload: { kind: "systemEvent", text: "original" },
    });
    expect(added.ok).toBe(true);
    const addedJob = added.payload as { id: string };
    const initial = await cronState.request("cron.get", { id: addedJob.id });
    const initialJob = initial.payload as {
      id: string;
      configRevision: string;
      updatedAtMs: number;
    };

    const runtimeOnly = await cronState.request("cron.update", {
      id: initialJob.id,
      patch: { state: { lastRunAtMs: 1_700_000_000_000 } },
    });
    expect(runtimeOnly.ok).toBe(true);
    expect(runtimeOnly.payload).toMatchObject({ configRevision: initialJob.configRevision });

    const first = await cronState.request("cron.update", {
      id: initialJob.id,
      expectedConfigRevision: initialJob.configRevision,
      patch: { description: "first writer" },
    });
    expect(first.ok).toBe(true);
    const firstJob = first.payload as { configRevision: string; updatedAtMs: number };
    expect(firstJob.configRevision).not.toBe(initialJob.configRevision);
    expect(firstJob.updatedAtMs).toBeGreaterThan(initialJob.updatedAtMs);

    const stale = await cronState.request("cron.update", {
      id: initialJob.id,
      expectedConfigRevision: initialJob.configRevision,
      patch: { description: "stale writer" },
    });
    expect(stale.ok).toBe(false);
    expect(stale.error).toMatchObject({
      code: "INVALID_REQUEST",
      details: {
        code: "CRON_JOB_CHANGED",
        expectedConfigRevision: initialJob.configRevision,
        actualConfigRevision: firstJob.configRevision,
      },
    });

    const current = await cronState.request("cron.get", { id: initialJob.id });
    expect(current.payload).toMatchObject({
      description: "first writer",
      updatedAtMs: firstJob.updatedAtMs,
    });
  });

  test("preserves an explicit main-session owner and rejects invalid chat delivery after default drift", async () => {
    await writeCronConfig({
      session: { mainKey: "main" },
      agents: { entries: { ops: {} } },
      channels: { telegram: { botToken: "telegram-token" } },
    });

    const cronState = await createDirectCronState();
    await cronState.prepareSessionReads("ops");

    const addRes = await cronState.addJob("main default agent drift", { agentId: "ops" });
    const jobId = expectCronJobIdFromResponse(addRes);

    await writeCronConfig({
      session: { mainKey: "main" },
      agents: { defaults: { systemAgent: { agentId: "main" } }, entries: { main: {}, ops: {} } },
      channels: { telegram: { botToken: "telegram-token" } },
    });

    const { agents } = cronState.context.getRuntimeConfig();
    const agentIds = Object.keys(agents?.entries ?? {});
    expect(agentIds).toContain("main");
    expect(agentIds).toContain("ops");
    expect(cronState.cron.getDefaultAgentId()).toBe("main");

    const before = await cronState.request("cron.get", { id: jobId });
    const updateRes = await cronState.request("cron.update", {
      id: jobId,
      patch: {
        name: "must not persist",
        delivery: { mode: "announce", channel: "telegram", to: "19098680" },
      },
    });

    expect(updateRes.ok).toBe(false);
    expect(updateRes.error?.message).toContain("cron channel delivery config");
    expect(await cronState.request("cron.get", { id: jobId })).toEqual(before);

    const renamed = await cronState.request("cron.update", {
      id: jobId,
      patch: { name: "renamed after default drift" },
    });
    expect(renamed.ok).toBe(true);
    expect(renamed.payload).toMatchObject({ name: "renamed after default drift", agentId: "ops" });

    for (const bindingPatch of [
      { agentId: "ops" },
      { sessionTarget: "main" },
      { payload: { kind: "systemEvent", text: "new work" } },
    ]) {
      const retargeted = await cronState.request("cron.update", {
        id: jobId,
        patch: { name: "retained explicit owner", ...bindingPatch },
      });
      expect(retargeted.ok, retargeted.error?.message).toBe(true);
      expect(retargeted.payload).toMatchObject({
        name: "retained explicit owner",
        agentId: "ops",
        sessionTarget: "main",
      });
      expect(await cronState.request("cron.get", { id: jobId })).toEqual(retargeted);
    }
  });

  test("writes cron run history and auto-runs due jobs", async ({ signal }) => {
    testState.cronEnabled = true;
    await writeCronConfig({
      agents: { defaults: { systemAgent: { agentId: "main" } }, entries: { main: {}, writer: {} } },
    });
    const events = createCronEventCollector(signal);
    const cronState = await createDirectCronState({ broadcast: events["broadcast"] });
    await cronState.prepareSessionReads("main", "writer");

    disposeCronEventConsumer = await installCronSystemEventConsumer();

    const addRes = await cronState.addJob("log test");
    const jobId = expectCronJobIdFromResponse(addRes);

    const finishedRun = events.wait(
      (payload) => payload?.jobId === jobId && payload?.action === "finished",
    );
    const runRes = await cronState.request("cron.run", { id: jobId, mode: "force" });
    expect(runRes.ok).toBe(true);
    expectEnqueuedRunPayload(runRes.payload);
    const manualRunId = (runRes.payload as { runId?: unknown } | null)?.runId;
    expect(typeof manualRunId).toBe("string");
    const finishedPayload = await finishedRun;
    expect(finishedPayload).toMatchObject({
      jobId,
      action: "finished",
      status: "ok",
      deliveryStatus: "not-requested",
    });

    const runsRes = await cronState.request("cron.runs", { id: jobId, limit: 50 });
    expect(rows(runsRes).at(-1)).toMatchObject({
      jobId,
      jobName: "log test",
      summary: "hello",
      deliveryStatus: "not-requested",
      runId: manualRunId,
    });
    const allRunsRes = await cronState.request("cron.runs", {
      scope: "all",
      limit: 50,
      statuses: ["ok"],
    });
    expect(rows(allRunsRes)).toContainEqual(expect.objectContaining({ jobId }));

    const writerAddResult = await cronState.cron.add(
      makeCronJob("writer log test", {
        agentId: "writer",
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "writer hello" },
      }),
    );
    const writerJobId = ("job" in writerAddResult ? writerAddResult.job : writerAddResult).id;
    const writerFinished = events.wait(
      (payload) => payload?.jobId === writerJobId && payload?.action === "finished",
    );
    const writerRun = await cronState.request("cron.run", { id: writerJobId, mode: "force" });
    expect(writerRun.ok).toBe(true);
    await writerFinished;

    const mainRuns = await cronState.request("cron.runs", { scope: "all", agentId: "main" });
    const writerRuns = await cronState.request("cron.runs", { scope: "all", agentId: "writer" });
    expect(rows(mainRuns)).not.toContainEqual(expect.objectContaining({ jobId: writerJobId }));
    expect(rows(writerRuns)).toContainEqual(expect.objectContaining({ jobId: writerJobId }));

    // Deleted jobs cannot establish an anonymous run audience; retained inventory needs admin.
    const removeWriter = await cronState.request("cron.remove", { id: writerJobId });
    expect(removeWriter.ok).toBe(true);
    const stored = readCronRunRecordsForTests(writerJobId);
    expect(stored).toEqual([expect.objectContaining({ jobId: writerJobId, agentId: "writer" })]);
    expect(stored[0]?.sessionKey).toBeUndefined();
    const history = { scope: "all", agentId: "writer" };
    const hidden = await cronState.request("cron.runs", history);
    expect(hidden.payload).toMatchObject({ entries: [], total: 0 });
    const admin = sharingPolicyClient({ scopes: ["operator.admin"] });
    const retainedWriterRuns = await directCronReq(cronState, "cron.runs", history, admin);
    expect(retainedWriterRuns.payload).toMatchObject({
      entries: [expect.objectContaining({ jobId: writerJobId })],
      total: 1,
    });

    const statusRes = await cronState.request("cron.status", {});
    expect(statusRes.ok).toBe(true);
    expect(statusRes.payload).toMatchObject({
      enabled: true,
      storePath: expect.stringContaining("openclaw.sqlite"),
    });

    await cronState.cron.start();
    const autoRes = await cronState.addJob("auto run test", {
      schedule: { kind: "at", at: new Date(Date.now() - 1).toISOString() },
      payload: { kind: "systemEvent", text: "auto" },
    });
    const autoJobId = expectCronJobIdFromResponse(autoRes);

    const autoFinished = events.wait(
      (payload) => payload?.jobId === autoJobId && payload?.action === "finished",
    );
    await autoFinished;
    const autoRuns = rows(await cronState.request("cron.runs", { id: autoJobId, limit: 10 }));
    expect(autoRuns.at(-1)).toMatchObject({ jobId: autoJobId });
  }, 45_000);

  test("bundled plugin runtime runs enabled automations and skips disabled ones", async ({
    signal,
  }) => {
    testState.cronEnabled = true;
    const events = createCronEventCollector(signal);
    const cronState = await createDirectCronState({ broadcast: events["broadcast"] });
    await cronState.prepareSessionReads();
    disposeCronEventConsumer = await installCronSystemEventConsumer();

    const addRes = await cronState.addJob("plugin runtime nudge", {
      schedule: { kind: "cron", expr: "0 3 1 1 *", tz: "America/Los_Angeles" },
      payload: { kind: "systemEvent", text: "plugin runtime nudge" },
    });
    const jobId = expectCronJobIdFromResponse(addRes);
    const finishedRun = events.wait(
      (payload) => payload.jobId === jobId && payload.action === "finished",
    );
    const runtime = createPluginRuntime();
    const runThroughPlugin = async (id: string) =>
      await withPluginRuntimeGatewayRequestScope(
        {
          context: cronState.context,
          client: {
            connect: { scopes: ["operator.read"] },
            internal: {
              agentRuntimeIdentity: {
                kind: "agentRuntime",
                agentId: "foreign-agent",
                sessionKey: "agent:foreign-agent:main",
                turnSourceAccountId: "default",
              },
            },
          } as never,
          isWebchatConnect: () => false,
          pluginId: "workboard",
          pluginOrigin: "bundled",
        },
        async () =>
          await runtime.gateway.request(
            "cron.run",
            { id, mode: "if-enabled" },
            { scopes: ["operator.admin"] },
          ),
      );

    const runRes = await runThroughPlugin(jobId);

    expect(runRes).toMatchObject({ ok: true, enqueued: true });
    await expect(finishedRun).resolves.toMatchObject({ jobId, action: "finished", status: "ok" });
    const runsRes = await cronState.request("cron.runs", { id: jobId, limit: 5 });
    expect(rows(runsRes)).toEqual([expect.objectContaining({ jobId })]);

    const disabledAddRes = await cronState.addJob("disabled plugin runtime nudge", {
      enabled: false,
      schedule: { kind: "cron", expr: "0 3 1 1 *", tz: "America/Los_Angeles" },
      payload: { kind: "systemEvent", text: "disabled plugin runtime nudge" },
    });
    const disabledJobId = expectCronJobIdFromResponse(disabledAddRes);
    await expect(runThroughPlugin(disabledJobId)).resolves.toMatchObject({
      ok: true,
      ran: false,
      reason: "disabled",
    });
    const disabledRuns = await cronState.request("cron.runs", { id: disabledJobId, limit: 5 });
    expect(rows(disabledRuns)).toEqual([]);
  });

  test("cron.run waitTimeoutMs returns the finished run, or only its runId when the wait ends first", async () => {
    const held = holdIsolatedRun();
    const { request, add, waitForJob } = await startCronClient();
    const jobId = await add("waited job", {
      sessionTarget: "isolated",
      payloadText: "report",
      delivery: { mode: "none" },
    });

    const pending = await request("cron.run", { id: jobId, waitTimeoutMs: 50 }, 5_000);
    expect(pending.ok).toBe(true);
    expect(pending.payload).toEqual({
      ok: true,
      enqueued: true,
      runId: expect.any(String),
      processInstanceId: getGatewayProcessInstanceId(),
    });
    await held.entered;
    const slowFinished = waitForJob(jobId);
    held.finish("late report");
    await slowFinished;

    cronIsolatedRun.mockResolvedValueOnce({ status: "ok", summary: "waited report" });
    const done = await request("cron.run", { id: jobId, waitTimeoutMs: 10_000 }, 15_000);
    expect(done.ok).toBe(true);
    const runId = expectEnqueuedRunPayload(done.payload);
    expect(done.payload).toMatchObject({
      run: { runId, status: "ok", completionStatus: "succeeded", summary: "waited report" },
    });
  });

  test("returns already-running without starting background work", async () => {
    const held = holdIsolatedRun();

    const { request, add, waitForJob } = await startCronClient();

    const { getGatewayLifecycleRuntime } = await import("./server-lifecycle-runtime-context.js");
    const runtime = expectDefined(getGatewayLifecycleRuntime(), "Gateway runtime");
    const resolveContext = expectDefined(getGatewayContextResolver(runtime), "Gateway context");
    await expectDefined(resolveContext(), "Gateway context").cron.start();

    const jobId = await add("busy job", {
      sessionTarget: "isolated",
      payloadText: "still busy",
      delivery: { mode: "none" },
    });
    const startedRun = waitForJob(jobId, "started");
    const firstRunRes = await request("cron.run", { id: jobId, mode: "force" }, 1_000);
    expect(firstRunRes.ok).toBe(true);
    expectEnqueuedRunPayload(firstRunRes.payload);
    await Promise.all([startedRun, held.entered]);
    expect(cronIsolatedRun).toHaveBeenCalledTimes(1);

    const secondRunRes = await request("cron.run", { id: jobId, mode: "force" }, 1_000);
    expect(secondRunRes.ok).toBe(true);
    expect(secondRunRes.payload).toEqual({
      ok: true,
      ran: false,
      reason: "already-running",
      processInstanceId: getGatewayProcessInstanceId(),
    });
    expect(cronIsolatedRun).toHaveBeenCalledTimes(1);

    const finishedRun = waitForJob(jobId);
    held.finish("busy done");
    await finishedRun;
  });

  test("posts authenticated primary and completion webhooks", async () => {
    await writeCronConfig({
      cron: { webhookToken: "cron-webhook-token", failureAlert: { after: 1 } },
    });

    fetchWithSsrFGuardMock.mockClear();

    const { request, add, run } = await startCronClient();

    disposeCronEventConsumer = await installCronSystemEventConsumer("send webhook");

    const notifyJobId = await add("webhook enabled", {
      delivery: { mode: "webhook", to: "https://example.invalid/cron-finished" },
    });
    const notifyFinished = await run(notifyJobId);
    const notifyCall = expectWebhook(
      0,
      "https://example.invalid/cron-finished",
      notifyJobId,
      "send webhook",
    );
    expect(notifyCall.headers.get("Content-Type")).toBe("application/json");
    expect(notifyFinished).toMatchObject({
      status: "ok",
      delivered: true,
      deliveryStatus: "delivered",
    });

    const notifyRuns = await request("cron.runs", { id: notifyJobId, limit: 10 });
    expect(rows(notifyRuns).at(-1)).toMatchObject({
      deliveryStatus: "delivered",
    });

    expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(1);

    const completionJobId = await add("announce plus completion webhook", {
      sessionTarget: "isolated",
      delivery: {
        mode: "announce",
        completionDestination: {
          mode: "webhook",
          to: "https://example.invalid/completion-destination",
        },
      },
    });
    await run(completionJobId);
    expectWebhook(1, "https://example.invalid/completion-destination", completionJobId, "ok");
  }, 60_000);

  test("omits raw summaries from failed cron webhook payloads", async () => {
    await writeCronConfig({ cron: { webhookToken: "cron-webhook-token" } });

    fetchWithSsrFGuardMock.mockClear();
    const { add, run } = await startCronClient();

    const rawSummary = [
      "stdout:",
      "To sign in, use a web browser to open https://microsoft.com/devicelogin",
      "and enter the code ABCD-1234 to authenticate.",
    ].join("\n");
    cronIsolatedRun.mockResolvedValueOnce({
      status: "error",
      error: "command exited with code 7",
      summary: rawSummary,
      diagnostics: {
        summary: rawSummary,
        entries: [
          {
            ts: 123,
            source: "exec",
            severity: "error",
            message: rawSummary,
          },
        ],
      },
    });
    const directJobId = await add("failed direct webhook", {
      sessionTarget: "isolated",
      delivery: { mode: "webhook", to: "https://example.invalid/failed-direct" },
    });
    await run(directJobId);
    const directCall = getWebhookCall(0);
    expect(directCall.url).toBe("https://example.invalid/failed-direct");
    expect(directCall.headers.get("Authorization")).toBe("Bearer cron-webhook-token");
    expect(directCall.body).toMatchObject({
      action: "finished",
      jobId: directJobId,
      status: "error",
      error: "command exited with code 7",
    });
    expect(directCall.body).not.toHaveProperty("summary");
    expect(directCall.body).not.toHaveProperty("diagnostics");
    expect(JSON.stringify(directCall.body)).not.toContain("ABCD-1234");
  }, 45_000);

  test("persists settled failure-alert outcomes for cron get and list", async ({ signal }) => {
    testState.sessionStorePath = path.join(caseDir, "sessions.json");
    await writeSessionStore({
      entries: { main: { sessionId: "cron-failure-alert-session", updatedAt: Date.now() } },
    });
    const { request, add, ws } = await startCronClient();
    await prepareGatewayReplyRuntimeForTest({ force: true });

    for (const outcome of ["delivered", "failed", "unreached"] as const) {
      const error = outcome === "failed" ? "alert transport rejected" : "adapter_returned_no_send";
      if (outcome === "failed") {
        fetchWithSsrFGuardMock.mockRejectedValueOnce(new Error(error));
      } else if (outcome === "unreached") {
        sendCronAnnouncePayloadStrictMock.mockImplementationOnce(async (params) => {
          params.onDeliveryState?.("not-delivered");
          return { status: "suppressed", reason: "adapter_returned_no_send" };
        });
      }
      cronIsolatedRun.mockResolvedValueOnce({ status: "error", error: "job failed" });
      const jobId = await add(`${outcome} failure alert`, {
        sessionTarget: "isolated",
        delivery: { mode: "none" },
        failureAlert:
          outcome === "unreached"
            ? { after: 1, mode: "announce", channel: "telegram", to: "123" }
            : { after: 1, mode: "webhook", to: `https://example.invalid/${outcome}-failure-alert` },
      });
      await runCronJobAndWaitForFailureAlert(ws, jobId, {
        fallback: outcome !== "delivered",
        signal,
      });
      const expected = {
        lastFailureNotificationDelivered: outcome === "delivered",
        lastFailureNotificationDeliveryStatus:
          outcome === "delivered" ? "delivered" : "not-delivered",
        ...(outcome === "delivered"
          ? {}
          : { lastFailureNotificationDeliveryError: expect.stringContaining(error) }),
      };
      const getResult = await request("cron.get", { id: jobId });
      expect(getResult.payload).toMatchObject(expected);
      for (const compact of [false, true]) {
        const listResult = await request("cron.list", {
          compact,
          includeDeliveryPreviews: false,
        });
        const listed = rows(listResult, "jobs").find((job) => job.id === jobId);
        expect(listed).toMatchObject(expected);
      }
    }
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
  }, 45_000);
  test("rejects malformed cron payload and trigger scripts before persistence", async () => {
    testState.cronEnabled = true;
    const cronState = await createDirectCronState();

    const response = await cronState.addJob("malformed script", {
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "script", script: "const x = ;" },
    });

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("INVALID_REQUEST");
    expect(response.error?.message).toContain(
      "cron script payload has a syntax error: Unexpected token (line 1, column 10)",
    );

    const triggerInput = makeCronJob("condition watcher", {
      wakeMode: "now",
      payload: { kind: "systemEvent", text: "changed" },
    });
    const invalidTrigger = { script: "const x = ;" };
    const expectedTriggerError =
      "cron trigger script has a syntax error: Unexpected token (line 1, column 10)";
    const invalidCreate = await cronState.request("cron.add", {
      ...triggerInput,
      trigger: invalidTrigger,
    });

    expect(invalidCreate.ok).toBe(false);
    expect(invalidCreate.error).toMatchObject({
      code: "INVALID_REQUEST",
      message: expect.stringContaining(expectedTriggerError),
    });
    expect((await loadCronStore(cronState.storePath)).jobs).toEqual([]);

    const validTrigger = { script: "return { fire: true }" };
    const created = await cronState.request("cron.add", { ...triggerInput, trigger: validTrigger });
    const jobId = expectCronJobIdFromResponse(created);
    const invalidUpdate = await cronState.request("cron.update", {
      id: jobId,
      patch: { trigger: invalidTrigger },
    });

    expect(invalidUpdate.ok).toBe(false);
    expect(invalidUpdate.error).toMatchObject({
      code: "INVALID_REQUEST",
      message: expect.stringContaining(expectedTriggerError),
    });
    expect((await loadCronStore(cronState.storePath)).jobs).toEqual([
      expect.objectContaining({ id: jobId, trigger: validTrigger }),
    ]);
  });

  registerCronRepairCases(() => caseDir, startCronClient, sendCronAnnouncePayloadStrictMock);

  test("explains how to keep an automation after its destination gains a worktree", async () => {
    const ownerKey = "agent:main:dashboard:cron-workspace-owner";
    const targetKey = "agent:main:dashboard:cron-workspace-target";
    const foreignTarget = `session:${targetKey}`;
    const ownerTarget = `session:${ownerKey}`;
    testState.sessionStorePath = path.join(caseDir, "sessions.json");
    await writeSessionStore({
      agentId: "main",
      entries: {
        [ownerKey]: { sessionId: "workspace-owner", updatedAt: Date.now() },
        [targetKey]: { sessionId: "workspace-target", updatedAt: Date.now() },
      },
    });
    const { request } = await startCronClient();
    const job = makeCronJob("workspace target validation", {
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: foreignTarget,
      payload: { kind: "agentTurn", message: "Check the dashboard." },
      delivery: { mode: "none" },
      owner: { agentId: "main", sessionKey: ownerKey },
    });
    const id = expectCronJobIdFromResponse(await request("cron.add", job));
    await writeSessionStore({
      agentId: "main",
      entries: {
        [targetKey]: {
          sessionId: "workspace-target",
          updatedAt: Date.now(),
          worktree: {
            id: "workspace-target-tree",
            branch: "workspace-target-tree",
            repoRoot: caseDir,
          },
        },
      },
    });
    const refused = {
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: expect.stringContaining(
          "Edit it to run there or choose “Its own session” instead.",
        ),
      },
    };
    expect(await request("cron.add", job)).toMatchObject(refused);
    expect(await request("cron.update", { id, patch: { enabled: false } })).toMatchObject({
      ok: true,
    });
    expect(await request("cron.update", { id, patch: { enabled: true } })).toMatchObject(refused);
    expect(await request("cron.get", { id })).toMatchObject({
      ok: true,
      payload: { id, sessionTarget: foreignTarget, enabled: false },
    });
    expect(
      await request("cron.update", { id, patch: { sessionTarget: ownerTarget, enabled: true } }),
    ).toMatchObject({ ok: true, payload: { id, sessionTarget: ownerTarget, enabled: true } });
  });

  test.for(["success", "error", "help"] as const)(
    "keeps compaction notices out of owner-topic repairs and alerts once on repeat failure (turn %s)",
    { timeout: 45_000 },
    async (outcome, { signal }) => {
      testState.cronEnabled = true;
      const group = "-100155462274";
      const ownerSessionKey = `agent:main:telegram:group:${group}:topic:42`;
      const hour = new Date().getUTCHours();
      testState.sessionStorePath = path.join(caseDir, "sessions.json");
      await writeSessionStore({
        agentId: "main",
        entries: {
          [ownerSessionKey]: {
            sessionId: "owner-topic-session",
            updatedAt: Date.now(),
            chatType: "group",
            deliveryContext: { channel: "telegram", to: group, threadId: 42 },
            lastChannel: "telegram",
            lastTo: group,
            lastThreadId: 42,
          },
        },
      });
      const { request, run } = await startCronClient();
      const proactive = await request(
        "cron.add",
        makeCronJob("Independent periodic check", {
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "isolated",
          payload: { kind: "agentTurn", message: "Check pending work." },
          delivery: { mode: "none" },
          activeHours: {
            start: `${String((hour + 2) % 24).padStart(2, "0")}:00`,
            end: `${String((hour + 3) % 24).padStart(2, "0")}:00`,
            timezone: "UTC",
          },
          idleOnly: true,
        }),
      );
      expect(proactive.ok, JSON.stringify(proactive.error ?? null)).toBe(true);
      await prepareGatewayReplyRuntimeForTest({ force: true });
      const repairTurnStarted = createDeferred();
      const finishRepairTurn = createDeferred();
      const help = "Where can I find the meeting sync instructions?";
      using chatDelivery = vi.spyOn(routedReplies, "routePreparedReply").mockResolvedValue({
        ok: true,
        delivered: true,
      });
      using blockDelivery = vi.spyOn(routedReplies, "routeReply").mockResolvedValue({
        ok: true,
        delivered: true,
      });
      const repairTurn = installCronRepairTurn(async (params) => {
        await params.onAgentEvent?.({
          stream: "compaction",
          data: { phase: "end", completed: true, qualityDegraded: true },
        });
        await params.onAgentEvent?.({ stream: "compaction", data: { phase: "context_bounded" } });
        repairTurnStarted.resolve();
        await finishRepairTurn.promise;
        if (outcome === "help") {
          return help;
        }
        return outcome === "error" ? { error: "The model provider timed out." } : "NO_REPLY";
      });
      cronIsolatedRun.mockResolvedValue({ status: "error", error: "scripts/sync.md is missing" });
      const added = await request(
        "cron.add",
        makeCronJob("meeting sync", {
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "Follow scripts/sync.md." },
          delivery: { mode: "announce", channel: "telegram", to: group, threadId: 42 },
          owner: { agentId: "main", sessionKey: ownerSessionKey },
        }),
      );
      expect(added.ok, JSON.stringify(added.error ?? null)).toBe(true);
      const jobId = expectCronJobIdFromResponse(added);

      try {
        await run(jobId);

        await withinTest(repairTurnStarted.promise, signal);
        expect(gatewayReplyMock).toHaveBeenCalledOnce();
        expect(repairTurn.context()).toMatchObject({
          SessionKey: ownerSessionKey,
          InternalTurnSource: "event",
          InputProvenance: { kind: "internal_system", sourceTool: "cron_failure_repair" },
          OriginatingChannel: "telegram",
          OriginatingTo: group,
          MessageThreadId: 42,
          BodyForAgent: expect.stringContaining("Automation repair request from the scheduler"),
        });
        expect(sendCronAnnouncePayloadStrictMock).not.toHaveBeenCalled();

        await run(jobId);
        await vi.waitFor(() => expect(sendCronAnnouncePayloadStrictMock).toHaveBeenCalledOnce());
        expect(cronIsolatedRun).toHaveBeenCalledTimes(2);
        expect(blockDelivery).not.toHaveBeenCalled();
      } finally {
        finishRepairTurn.resolve();
      }
      if (outcome === "help") {
        await vi.waitFor(() => expect(chatDelivery).toHaveBeenCalledOnce());
        expect(chatDelivery.mock.calls[0]?.[0]).toMatchObject({
          channel: "telegram",
          to: group,
          threadId: 42,
          plan: { payload: { text: help } },
        });
      } else {
        expect(chatDelivery).not.toHaveBeenCalled();
      }
      await run(jobId);
      expect(sendCronAnnouncePayloadStrictMock).toHaveBeenCalledOnce();
      expect(gatewayReplyMock).toHaveBeenCalledOnce();
    },
  );
});
