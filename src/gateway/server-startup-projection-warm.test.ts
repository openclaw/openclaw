import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { waitForGatewayStartup } from "../../test/helpers/gateway-startup.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import * as hostAccount from "../infra/host-account-name.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { readResidentGatewayOwnerProfile } from "../state/user-profile-list.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { getFreePort } from "../test-utils/ports.js";
import { buildControlUiSessionEntryUrl } from "./control-ui-session-entry-path.js";
import { createGatewayKernel } from "./server-kernel.js";
import * as postReadyRelease from "./server-post-ready-release.js";
import type { GatewayServer } from "./server-public.js";
import * as restartResume from "./session-restart-resume.js";
import * as rowReads from "./session-row-database-facts.js";
import * as projections from "./session-row-projection.js";
import * as sessionLists from "./session-utils-list.js";
import { connectGatewayClient } from "./test-helpers.e2e.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";

function observeProjectionDisposal(afterCreate?: () => Promise<void>) {
  const createProjection = projections.createSessionRowProjection;
  const disposed = vi.fn();
  vi.spyOn(projections, "createSessionRowProjection").mockImplementation(async (params) => {
    const projection = await createProjection(params);
    const dispose = projection.dispose;
    vi.spyOn(projection, "dispose").mockImplementation(disposed.mockImplementation(dispose));
    await afterCreate?.();
    return projection;
  });
  return disposed;
}

const token = "startup-projection-synthetic-token";
const basePath = "/health";
const startupOptions = { bind: "loopback", controlUiEnabled: false } as const;
const authenticatedOptions = {
  ...startupOptions,
  auth: { mode: "token", token },
  sidecarStartup: "defer",
} as const;
let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await state?.cleanup();
});

async function createStartupState({
  ui = false,
  anonymous = false,
  profile = "standard",
}: { ui?: boolean; anonymous?: boolean; profile?: "standard" | "lean" } = {}) {
  const port = await getFreePort();
  state = await createOpenClawTestState({
    label: "startup-projection",
    layout: "home",
    env: { ...KERNEL_TEST_ENV },
  });
  await state.writeConfig({
    gateway: {
      resources: { profile },
      auth: anonymous ? { mode: "none" } : { mode: "token", token },
      controlUi: ui
        ? { enabled: true, basePath, root: state.statePath("synthetic-ui") }
        : { enabled: false },
      port,
    },
    ...(!anonymous && { agents: { defaults: { model: "unit-test/model", utilityModel: "" } } }),
    plugins: { enabled: false },
    discovery: { mdns: { mode: "off" } },
    cron: { enabled: false },
  });
  state.applyEnv();
  return port;
}

it("warms the recent page without gating startup and joins it before projection disposal", async ({
  signal,
}) => {
  const port = await createStartupState({ ui: true });
  const projectionEntered = createDeferred();
  const releaseProjection = createDeferred();
  const releaseTransport = createDeferred();
  const listenerBound = createDeferred();
  const releaseListening = createDeferred();
  const earlyRuntimeEntered = createDeferred();
  const releaseEarlyRuntime = createDeferred();
  const entryReceived = createDeferred<ServerResponse>();
  const secondEntryReceived = createDeferred<ServerResponse>();
  const entryClosed = createDeferred();
  const firstPage =
    createDeferred<Awaited<ReturnType<typeof sessionLists.listProjectedSessions>>>();
  const releaseFirstPage = createDeferred();
  const firstPageClosing = createDeferred();
  const resumeEntered = createDeferred();
  const releaseResume = createDeferred();
  const projectionDisposed = vi.fn();
  const requests = new AbortController();
  const earlyRequest = new AbortController();
  const requestSignal = AbortSignal.any([signal, requests.signal]);
  const waitFor = <T>(gate: PromiseLike<T>, operation: PromiseLike<unknown>) =>
    withinTest(
      awaitGateBeforeSettlement(gate, operation, "Checkpoint must precede settlement"),
      signal,
    );
  const entryPath = `${buildControlUiSessionEntryUrl(`${basePath}/chat/main/topic`, basePath)}&probe=1`;
  let startup: Promise<GatewayServer> | undefined;
  let startupFinished = false;
  let earlyEntryRequest: Promise<Response> | undefined;
  let entryRequest: Promise<Response> | undefined;
  let closing: Promise<void> | undefined;
  try {
    const resumeMarkedSessions = restartResume.resumeMarkedSessions;
    vi.spyOn(restartResume, "resumeMarkedSessions").mockImplementation(async (...args) => {
      resumeEntered.resolve();
      await releaseResume.promise;
      return resumeMarkedSessions(...args);
    });
    await state.writeText(
      "synthetic-ui/index.html",
      "<!doctype html><title>Startup fixture</title>",
    );
    vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", "");
    vi.spyOn(hostAccount, "resolveHostAccountName").mockResolvedValue("Startup Owner");
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: "agent:main:topic" },
      { sessionId: "startup-http-topic", updatedAt: 1 },
    );
    const listProjectedSessions = sessionLists.listProjectedSessions;
    vi.spyOn(sessionLists, "listProjectedSessions").mockImplementationOnce(async (...args) => {
      const result = await listProjectedSessions(...args);
      const workSignal = getAsyncWorkSignal();
      expect(workSignal).toBeDefined();
      workSignal?.addEventListener("abort", () => firstPageClosing.resolve(), { once: true });
      firstPage.resolve(result);
      await releaseFirstPage.promise;
      return result;
    });
    const createProjection = projections.createSessionRowProjection;
    vi.spyOn(projections, "createSessionRowProjection").mockImplementation(async (params) => {
      projectionEntered.resolve();
      await releaseProjection.promise;
      const projection = await createProjection(params);
      const dispose = projection.dispose;
      vi.spyOn(projection, "dispose").mockImplementation(
        projectionDisposed.mockImplementation(dispose),
      );
      return projection;
    });
    const transportModule = await import("./server-runtime-state.js");
    const createTransport = transportModule.createGatewayHttpTransport;
    vi.spyOn(transportModule, "createGatewayHttpTransport").mockImplementation(async (params) => {
      await releaseTransport.promise;
      const transport = await createTransport(params);
      const entryResponses = [entryReceived, secondEntryReceived];
      transport.httpServer.on("request", (req, res) => {
        if (req.url === entryPath) {
          entryResponses.shift()?.resolve(res);
          res.once("close", entryClosed.resolve);
        }
      });
      return {
        ...transport,
        startListening: async () => {
          await transport.startListening();
          listenerBound.resolve();
          await releaseListening.promise;
        },
      };
    });
    const earlyModule = await import("./server-startup-early.js");
    const startEarlyRuntime = earlyModule.startGatewayEarlyRuntime;
    vi.spyOn(earlyModule, "startGatewayEarlyRuntime").mockImplementation(async (...args) => {
      earlyRuntimeEntered.resolve();
      await releaseEarlyRuntime.promise;
      return startEarlyRuntime(...args);
    });
    const { startGatewayServerCore } = await import("./server-start.js");
    startup = startGatewayServerCore(port, {
      ...authenticatedOptions,
      controlUiEnabled: true,
    }).then((server) => {
      startupFinished = true;
      return server;
    });
    await waitFor(projectionEntered.promise, startup);
    releaseTransport.resolve();
    await waitFor(listenerBound.promise, startup);
    const read = (path: string, fetchSignal = requestSignal) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: fetchSignal,
      });
    earlyEntryRequest = read(entryPath, AbortSignal.any([requestSignal, earlyRequest.signal]));
    void earlyEntryRequest.catch(() => {});
    const entryResponse = await waitFor(entryReceived.promise, earlyEntryRequest);
    await waitFor(projectionEntered.promise, earlyEntryRequest);
    for (const [path, expectedStatus, expectedBody] of [
      ["/healthz", 200, { ok: true, status: "live" }],
      ["/startupz", 503, { ok: false, status: "starting" }],
      ["/readyz", 503, { ready: false }],
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: requestSignal });
      expect(response.status, path).toBe(expectedStatus);
      expect(await response.json(), path).toMatchObject(expectedBody);
    }
    expect(entryResponse.writableEnded).toBe(false);
    earlyRequest.abort();
    await withinTest(entryClosed.promise, signal);
    entryRequest = read(entryPath);
    const secondEntryResponse = await waitFor(secondEntryReceived.promise, entryRequest);
    expect(secondEntryResponse.writableEnded).toBe(false);
    releaseListening.resolve();
    await waitFor(earlyRuntimeEntered.promise, startup);
    expect(secondEntryResponse.writableEnded).toBe(false);
    releaseProjection.resolve();
    expect((await entryRequest).status).toBe(204);
    expect(readResidentGatewayOwnerProfile(resolveOpenClawStateSqlitePath())?.displayName).toBe(
      "Startup Owner",
    );
    expect(startupFinished).toBe(false);
    const warmed = await waitFor(firstPage.promise, startup);
    expect(warmed.sessions.map((row) => row.key)).toEqual(["agent:main:topic"]);
    releaseEarlyRuntime.resolve();
    const server = await startup;
    await server.startupSettled;
    await withinTest(resumeEntered.promise, signal);
    const pendingResume = await read("/startupz");
    expect(pendingResume.status).toBe(503);
    expect(await pendingResume.json()).toMatchObject({ ok: false, status: "starting" });
    releaseResume.resolve();
    await waitForGatewayStartup(port);
    expect(startupFinished).toBe(true);
    const unauthorized = await fetch(`http://127.0.0.1:${port}${entryPath}`, {
      signal: requestSignal,
    });
    expect(unauthorized.status).toBe(401);
    await unauthorized.arrayBuffer();
    closing = server.close();
    await waitFor(firstPageClosing.promise, closing);
    expect(projectionDisposed).not.toHaveBeenCalled();
    releaseFirstPage.resolve();
    await closing;
    expect(projectionDisposed).toHaveBeenCalledOnce();
  } finally {
    releaseTransport.resolve();
    releaseProjection.resolve();
    releaseListening.resolve();
    releaseEarlyRuntime.resolve();
    releaseFirstPage.resolve();
    releaseResume.resolve();
    requests.abort();
    const server = await startup?.catch(() => undefined);
    await (closing ?? server?.close());
    await earlyEntryRequest?.catch(() => undefined);
    await entryRequest?.catch(() => undefined);
  }
});

it.for(["release", "close", "startup-failure"] as const)(
  "defers lean optional prewarm without holding real lists or cleanup (%s)",
  async (outcome, { signal }) => {
    const port = await createStartupState({ ui: true, profile: "lean" });
    await state.writeText(
      "synthetic-ui/index.html",
      "<!doctype html><title>Startup fixture</title>",
    );
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: "agent:main:first-list" },
      { sessionId: "first-list-session", updatedAt: 10, visibility: "shared" },
    );
    const disposed = observeProjectionDisposal();
    const listProjectedSessions = sessionLists.listProjectedSessions;
    const list = vi.spyOn(sessionLists, "listProjectedSessions");
    let releasePostReadyWork: (() => void) | undefined;
    vi.spyOn(postReadyRelease, "schedulePostReadyWorkRelease").mockImplementation((params) => {
      expect(params.profile).toBe("lean");
      releasePostReadyWork = params.release;
    });
    const failure = new Error("Synthetic startup failure after request initialization");
    if (outcome === "startup-failure") {
      const startupModule = await import("./server-startup-finish.js");
      const finishStartup = startupModule.finishGatewayStartup;
      vi.spyOn(startupModule, "finishGatewayStartup").mockImplementation(async (params) => {
        await (
          await finishStartup(params)
        ).startupSettled;
        throw failure;
      });
    }
    let server: GatewayServer | undefined;
    let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
    const releaseFirstList = createDeferred();
    let firstList: Promise<unknown> | undefined;
    try {
      const { startGatewayServerCore } = await import("./server-start.js");
      const startup = startGatewayServerCore(port, {
        ...authenticatedOptions,
        controlUiEnabled: true,
      });
      if (outcome === "startup-failure") {
        await expect(startup).rejects.toBe(failure);
      } else {
        server = await startup;
        await server.startupSettled;
        expect(releasePostReadyWork).toBeDefined();
        expect(list).not.toHaveBeenCalled();
        expect(getActiveGatewayRootWorkCount()).toBe(0);
        if (outcome === "release") {
          const firstListEntered = createDeferred();
          const warmed = createDeferred();
          list.mockImplementation(async (...args) => {
            if (args[0].context) {
              firstListEntered.resolve();
              await releaseFirstList.promise;
            }
            const result = await listProjectedSessions(...args);
            if (!args[0].context) {
              warmed.resolve();
            }
            return result;
          });
          client = await connectGatewayClient({
            url: `ws://127.0.0.1:${port}`,
            token,
            scopes: ["operator.admin"],
          });
          firstList = client.request("sessions.list", { limit: 100 });
          await withinTest(
            awaitGateBeforeSettlement(
              firstListEntered.promise,
              firstList,
              "First list did not enter",
            ),
            signal,
          );
          expect(getActiveGatewayRootWorkCount()).toBeGreaterThan(0);
          releaseFirstList.resolve();
          expect(await firstList).toMatchObject({
            sessions: [expect.objectContaining({ key: "agent:main:first-list" })],
            totalCount: 1,
          });
          releasePostReadyWork!();
          await withinTest(warmed.promise, signal);
        }
        await client?.stopAndWait();
        client = undefined;
        await server.close();
        server = undefined;
      }
      if (outcome !== "release") {
        expect(list).not.toHaveBeenCalled();
      }
      expect(disposed).toHaveBeenCalledOnce();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(getActiveSecretsRuntimeConfigSnapshot()).toBeNull();
    } finally {
      releaseFirstList.resolve();
      await firstList?.catch(() => undefined);
      await client?.stopAndWait();
      await server?.close();
    }
  },
);

it.each([false, true])(
  "keeps headless rows lazy and serves sessions.list (configured UI: %s)",
  async (ui) => {
    const port = await createStartupState({ ui });
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: "agent:main:headless" },
      { sessionId: "headless-session", updatedAt: 10, visibility: "shared" },
    );
    const list = vi.spyOn(sessionLists, "listProjectedSessions");
    const { startGatewayServerCore } = await import("./server-start.js");
    const server = await startGatewayServerCore(port, {
      ...authenticatedOptions,
      controlUiEnabled: ui ? false : undefined,
    });
    let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
    try {
      await server.startupSettled;
      expect(list).not.toHaveBeenCalled();
      client = await connectGatewayClient({
        url: `ws://127.0.0.1:${port}`,
        token,
        scopes: ["operator.admin"],
      });
      expect(await client.request("sessions.list", { limit: 100 })).toMatchObject({
        sessions: [expect.objectContaining({ key: "agent:main:headless" })],
        totalCount: 1,
      });
      expect(list).toHaveBeenCalledOnce();
    } finally {
      await client?.stopAndWait();
      await server.close();
    }
  },
);

it("joins and disposes a warming projection when transport creation fails", async ({ signal }) => {
  const port = await createStartupState({ anonymous: true });
  const projectionEntered = createDeferred();
  const releaseProjection = createDeferred();
  const transportFailed = createDeferred();
  const failure = new Error("Synthetic transport failure");
  let startup: Promise<GatewayServer> | undefined;
  let settled = false;
  try {
    const disposed = observeProjectionDisposal(async () => {
      projectionEntered.resolve();
      await releaseProjection.promise;
    });
    const transportModule = await import("./server-runtime-state.js");
    vi.spyOn(transportModule, "createGatewayHttpTransport").mockImplementation(async () => {
      await projectionEntered.promise;
      transportFailed.resolve();
      throw failure;
    });
    const { startGatewayServerCore } = await import("./server-start.js");
    startup = startGatewayServerCore(port, startupOptions);
    const markSettled = () => {
      settled = true;
    };
    void startup.then(markSettled, markSettled);
    await withinTest(
      awaitGateBeforeSettlement(transportFailed.promise, startup, "Transport did not fail"),
      signal,
    );
    expect(settled).toBe(false);
    expect(disposed).not.toHaveBeenCalled();
    releaseProjection.resolve();
    await expect(startup).rejects.toBe(failure);
    expect(disposed).toHaveBeenCalledOnce();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
    expect(getActiveSecretsRuntimeConfigSnapshot()).toBeNull();
  } finally {
    releaseProjection.resolve();
    projectionEntered.resolve();
    const server = await startup?.catch(() => undefined);
    await server?.close();
  }
});

it("serves startup and readiness probes with missing worktree registry records", async () => {
  const port = await createStartupState();
  const repoRoot = state.statePath("offline-repository");
  runOpenClawAgentWriteTransaction(
    () => {
      for (let index = 0; index < 8; index++) {
        const name = `offline-${index}`;
        replaceSessionEntrySync(
          { agentId: "main", sessionKey: `agent:main:${name}` },
          {
            sessionId: name,
            updatedAt: index + 1,
            worktree: { id: name, branch: `openclaw/${name}`, repoRoot },
          },
        );
      }
    },
    { agentId: "main" },
  );
  const release = createDeferred();
  const realpath = fs.realpath;
  vi.spyOn(fs, "realpath").mockImplementation(async (path, options) => {
    if (path === repoRoot) {
      await release.promise;
    }
    return realpath(path, options);
  });
  const { startGatewayServerCore } = await import("./server-start.js");
  const startup = startGatewayServerCore(port, authenticatedOptions);
  void startup.catch(() => {});
  try {
    await waitForGatewayStartup(port);
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
  } finally {
    release.resolve();
    await (await startup).close();
  }
});

it("refuses startup and disposes its projection when initial rows fail after the first batch", async () => {
  const port = await createStartupState();
  let kernel: Awaited<ReturnType<typeof createGatewayKernel>> | undefined;
  try {
    runOpenClawAgentWriteTransaction(
      () => {
        for (let index = 0; index <= MAX_SESSION_ROW_FACTS_KEYS; index++) {
          replaceSessionEntrySync(
            { agentId: "main", sessionKey: `agent:main:startup-warm-${index}` },
            { sessionId: `startup-warm-${index}`, updatedAt: index + 1 },
          );
        }
      },
      { agentId: "main" },
    );
    const failure = new Error("Initial session row batch unavailable");
    const readFacts = rowReads.withSessionRowDatabaseFacts;
    let batches = 0;
    vi.spyOn(rowReads, "withSessionRowDatabaseFacts").mockImplementation(async (...args) => {
      if ((args[0].selected ?? args[0].dirty).size > 0 && ++batches > 1) {
        throw failure;
      }
      return readFacts(...args);
    });
    const disposed = observeProjectionDisposal();
    const startup = createGatewayKernel(port, authenticatedOptions).then((created) => {
      kernel = created;
    });
    await expect(startup).rejects.toBe(failure);
    expect(batches).toBeGreaterThan(1);
    expect(disposed).toHaveBeenCalledOnce();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
    expect(getActiveSecretsRuntimeConfigSnapshot()).toBeNull();
  } finally {
    await kernel?.closeOnStartupFailure();
  }
});
