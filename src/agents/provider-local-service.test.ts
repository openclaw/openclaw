import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { setTimeout as waitForProcessTick } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import {
  captureSecretRedactionRegistrySnapshot,
  installSecretRedactionRegistrySnapshot,
  isSecretValueRegisteredForRedaction,
} from "../logging/secret-redaction-registry.js";
import { attachModelProviderRuntimePluginHandle } from "../plugins/provider-hook-runtime.js";
import type { ProviderPlugin } from "../plugins/provider-plugin.types.js";
import { mintSecretSentinel } from "../secrets/sentinel.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { killPidIfAlive, readPidFile } from "../test-utils/process-tree.js";
import { agentProcessTestEntrypoints } from "./process-runtime.test-support.js";
import { getLocalServiceDiagnosticTail } from "./provider-local-service-diagnostics.js";
import { withOriginBoundLocalServiceHeaders } from "./provider-local-service-reconcile.js";
import type { ProviderLocalServiceLease } from "./provider-local-service-target.js";
import {
  attachModelProviderLocalService,
  createConfiguredProviderLocalServiceAcquirer,
  ensureModelProviderLocalService,
  ensureProviderLocalService,
  getManagedProviderLocalServiceDiagnosticsForTest,
  stopManagedProviderLocalServices,
} from "./provider-local-service.js";
import {
  createProviderLocalServiceTestFixture,
  ONE_SHOT_HOST_READY_KIND,
  waitForReadyOneShotHostExit,
} from "./provider-local-service.test-support.js";
import { hasManagedProviderLocalServices } from "./provider-runtime-lifecycle.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

type LocalService = Parameters<typeof attachModelProviderLocalService>[1];
const baseUrl = (port: number) => `http://127.0.0.1:${port}/v1`;
function localService(port: number, overrides: Partial<LocalService> = {}): LocalService {
  return {
    command: process.execPath,
    args: [
      "-e",
      `require("node:http").createServer((req,res)=>res.end("ok")).listen(${port},"127.0.0.1");`,
    ],
    healthUrl: `${baseUrl(port)}/models`,
    readyTimeoutMs: 5_000,
    idleStopMs: 1,
    ...overrides,
  };
}

function scriptService(port: number, script: string, overrides: Partial<LocalService> = {}) {
  return localService(port, { args: ["-e", script], ...overrides });
}

function serviceTarget(port: number, providerId: string, service: LocalService) {
  return { providerId, baseUrl: baseUrl(port), service };
}

function serviceModel(port: number, provider: string, service = localService(port)) {
  return attachModelProviderLocalService(
    makeProviderModelFixture<"openai-completions">({
      id: "demo",
      provider,
      api: "openai-completions",
      baseUrl: baseUrl(port),
    }),
    service,
  );
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function verifyOneShotExit(
  target: ReturnType<typeof serviceTarget>,
  body: string,
  pidPath: string,
  signal?: AbortSignal,
) {
  const moduleUrl = resolveRuntimeWorkerUrl(agentProcessTestEntrypoints.providerLocalService);
  const script = [
    `import fs from "node:fs";`,
    `import { ensureProviderLocalService, getManagedProviderLocalServiceDiagnosticsForTest } from ${JSON.stringify(moduleUrl.href)};`,
    `if (!process.send) throw new Error("missing one-shot host IPC");`,
    `process.on("disconnect", () => {});`,
    `const target = ${JSON.stringify(target)};`,
    body,
    `process.send({ kind: ${JSON.stringify(ONE_SHOT_HOST_READY_KIND)} });`,
  ].join("\n");
  const parent = spawn(
    process.execPath,
    [...resolveRuntimeWorkerArgv(moduleUrl).slice(0, -1), "--input-type=module", "-e", script],
    { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  let stderr = "";
  parent.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  let pid: number | undefined;
  try {
    const exited = waitForReadyOneShotHostExit(parent, () => stderr);
    expect(signal ? await withinTest(exited, signal) : await exited, stderr).toEqual({
      code: 0,
      signal: null,
    });
    pid = await readPidFile(pidPath);
    if (signal) {
      while (isPidAlive(pid)) {
        await waitForProcessTick(10, undefined, { signal });
      }
      expect(isPidAlive(pid)).toBe(false);
    }
  } finally {
    killPidIfAlive(parent.pid);
    killPidIfAlive(pid ?? (await readPidFile(pidPath).catch(() => undefined)));
  }
}

function configuredAcquirer(
  providerId: string,
  configuredUrl: string,
  service: LocalService,
  baseURL?: string,
) {
  const provider = { baseUrl: configuredUrl, baseURL, models: [], localService: service };
  return createConfiguredProviderLocalServiceAcquirer(() => ({
    models: { providers: { [providerId]: provider } },
  }));
}

async function listen(server: net.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("missing test server port");
  }
  return address.port;
}

async function waitForProbeFailure(url: string): Promise<void> {
  await expect
    .poll(async () => !(await fetch(url).catch(() => null)), { timeout: 2_000, interval: 50 })
    .toBe(true);
}

async function withSpawnReadyHealthProbe<T>(run: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    try {
      return await realFetch(input, init);
    } catch (initialError) {
      const requestUrl = input instanceof Request ? input.url : input.toString();
      const spawned = getManagedProviderLocalServiceDiagnosticsForTest().some(
        (diagnostics) => diagnostics.healthUrl === requestUrl && diagnostics.pid !== undefined,
      );
      if (!spawned || init?.signal?.aborted) {
        throw initialError;
      }

      const deadline = Date.now() + 1_000;
      let latestError = initialError;
      while (Date.now() < deadline) {
        await waitForProcessTick(5);
        try {
          return await realFetch(input, init);
        } catch (error) {
          latestError = error;
          if (init?.signal?.aborted) {
            break;
          }
        }
      }
      throw latestError;
    }
  });

  try {
    return await run();
  } finally {
    fetchSpy.mockRestore();
  }
}

describe("provider local service", () => {
  const fixture = createProviderLocalServiceTestFixture();
  const tempDirs = createTempDirTracker();
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fixture.cleanup();
    tempDirs.cleanup();
  });

  it("starts an on-demand local service and stops it after idle", async () => {
    const port = await fixture.claimPort();
    onTestFinished(registerProcessExitCleanup(() => {}));
    const exitListeners = process.listenerCount("exit");
    const healthUrl = `http://127.0.0.1:${port}/v1/models`;
    const reconcile = vi.fn<NonNullable<ProviderPlugin["reconcileLocalService"]>>(async () => {
      expect((await fetch(healthUrl)).ok).toBe(true);
    });
    const model = attachModelProviderRuntimePluginHandle(serviceModel(port, "local-demo"), {
      plugin: { reconcileLocalService: reconcile },
    } as never);

    const acquire = (signal?: AbortSignal) =>
      ensureModelProviderLocalService(model, undefined, signal);
    const firstLease = expectDefined(
      await withSpawnReadyHealthProbe(acquire),
      "Expected first lease",
    );
    expect(process.listenerCount("exit")).toBe(exitListeners);
    const secondLease = expectDefined(await acquire(), "Expected second lease");
    for (let index = 0; index < 8; index++) {
      const lease = expectDefined(
        await ensureProviderLocalService(
          serviceTarget(port, `local-alias-${index}`, localService(port)),
        ),
        "Expected alias lease",
      );
      expect(process.listenerCount("exit")).toBe(exitListeners);
      lease.release();
      expect(process.listenerCount("exit")).toBe(exitListeners);
    }
    reconcile.mockImplementationOnce(() => {
      throw new Error("reconcile failed");
    });
    await expect(acquire()).rejects.toThrow("reconcile failed");
    const controller = new AbortController();
    const abort = new Error("reconcile aborted");
    reconcile.mockImplementationOnce(async ({ signal }) => {
      controller.abort(abort);
      throw signal?.reason;
    });
    await expect(acquire(controller.signal)).rejects.toThrow(abort.message);

    const reconciliation = createDeferredCore();
    const reconcileStarted = createDeferredCore();
    const lateController = new AbortController();
    const lateAbort = new Error("late reconcile abort");
    reconcile.mockImplementationOnce(() => {
      reconcileStarted.resolve();
      return reconciliation.promise;
    });
    const lateAcquire = acquire(lateController.signal);
    await reconcileStarted.promise;
    lateController.abort(lateAbort);
    reconciliation.resolve();
    await expect(lateAcquire).rejects.toThrow(lateAbort.message);

    expect(reconcile).toHaveBeenCalledTimes(5);
    expect((await fetch(healthUrl)).ok).toBe(true);
    firstLease.release();
    firstLease.release();
    expect((await fetch(healthUrl)).ok).toBe(true);
    secondLease.release();
    await waitForProbeFailure(healthUrl);
    await stopManagedProviderLocalServices();
    expect(hasManagedProviderLocalServices()).toBe(false);
    expect(process.listenerCount("exit")).toBe(exitListeners);
  });

  it("resolves process configuration for root and exact legacy baseURL endpoints", async () => {
    const port = await fixture.claimPort();
    const providerId = "gpu-spark";
    const rootBaseUrl = `http://127.0.0.1:${port}`;
    const healthUrl = `${rootBaseUrl}/v1/models`;
    const acquire = configuredAcquirer(providerId, "", localService(port), `127.0.0.1:${port}/V1`);

    const rootLease = await withSpawnReadyHealthProbe(() =>
      acquire({
        providerId,
        baseUrl: rootBaseUrl,
        service: { command: "caller-controlled" },
      } as Parameters<typeof acquire>[0]),
    );
    const configuredLease = await acquire({ providerId, baseUrl: `${rootBaseUrl}/V1` });

    expect(rootLease && configuredLease).toBeDefined();
    expect((await fetch(healthUrl)).ok).toBe(true);
    [rootLease, configuredLease].forEach((lease) => lease?.release());
    await waitForProbeFailure(healthUrl);
  });

  it("allows a default loopback endpoint when provider baseUrl is empty", async () => {
    const port = await fixture.claimPort();
    const healthUrl = `http://127.0.0.1:${port}/v1/models`;
    const acquire = configuredAcquirer("gpu-default", "", localService(port));

    const lease = await withSpawnReadyHealthProbe(() =>
      acquire({
        providerId: "gpu-default",
        baseUrl: `http://127.0.0.1:${port}/v1`,
      }),
    );

    expect(lease).toBeDefined();
    lease?.release();
    await waitForProbeFailure(healthUrl);
  });

  it.each([
    [
      "plugin-selected probe host",
      "http://127.0.0.1:11434/v1",
      "http://169.254.169.254/latest/meta-data",
    ],
    ["remote endpoint with empty configuration", "", "http://memory.example/v1"],
  ])("rejects %s", async (_label, configuredUrl, requestedUrl) => {
    const acquire = configuredAcquirer("gpu-spark", configuredUrl, {
      command: process.execPath,
      args: ["--version"],
    });
    await expect(acquire({ providerId: "gpu-spark", baseUrl: requestedUrl })).rejects.toThrow(
      "must match models.providers.gpu-spark.baseUrl",
    );
  });

  it("caps oversized local service idle stop timers", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const port = await fixture.claimPort();
    const model = serviceModel(
      port,
      "local-huge-idle",
      localService(port, { idleStopMs: Number.MAX_SAFE_INTEGER }),
    );

    try {
      const lease = await withSpawnReadyHealthProbe(() => ensureModelProviderLocalService(model));

      expectDefined(lease, "Expected local service lease").release();

      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_TIMEOUT_MS);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it("only sends origin-bound headers to readiness probes on the configured origin", async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers);
      res.end("ready");
    });
    const port = await listen(server);
    try {
      const headers = { Authorization: "Bearer probe-test", "X-Tenant": "private" };
      for (const originPort of [port, await fixture.claimPort()]) {
        const url = baseUrl(originPort);
        const acquire = configuredAcquirer("local-probe", url, localService(port));
        const lease = await acquire(
          withOriginBoundLocalServiceHeaders({ providerId: "local-probe", baseUrl: url, headers }),
        );
        lease?.release();
      }
      expect(seen).toHaveLength(2);
      expect(seen[0]).toMatchObject({ authorization: "Bearer probe-test", "x-tenant": "private" });
      expect(seen[1]?.authorization).toBeUndefined();
      expect(seen[1]?.["x-tenant"]).toBeUndefined();
    } finally {
      await closeServer(server);
    }
  });

  it("does not carry bound headers across a health redirect", async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const other = http.createServer((req, res) => {
      seen.push(req.headers);
      res.end("ready");
    });
    const destination = baseUrl(await listen(other));
    const api = http.createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(302, { location: destination }).end();
    });
    try {
      const port = await listen(api);
      const url = baseUrl(port);
      const acquire = configuredAcquirer("local-probe", url, localService(port));
      const lease = await acquire(
        withOriginBoundLocalServiceHeaders({
          providerId: "local-probe",
          baseUrl: url,
          headers: { "Content-Language": "private", "X-Api-Key": "local-key" },
        }),
      );
      lease?.release();
      expect(seen).toHaveLength(2);
      expect(seen[0]).toMatchObject({ "content-language": "private", "x-api-key": "local-key" });
      expect(seen[1]?.["content-language"]).toBeUndefined();
      expect(seen[1]?.["x-api-key"]).toBeUndefined();
    } finally {
      await Promise.all([closeServer(api), closeServer(other)]);
    }
  });

  it("explains a denied cross-origin health redirect without blaming the API credential", async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const other = http.createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(403).end();
    });
    const destination = baseUrl(await listen(other));
    const api = http.createServer((_req, res) => {
      res.writeHead(302, { location: destination }).end();
    });
    try {
      const port = await listen(api);
      const url = baseUrl(port);
      const acquire = configuredAcquirer("local-probe", url, localService(port));
      await expect(
        acquire(
          withOriginBoundLocalServiceHeaders({
            providerId: "local-probe",
            baseUrl: url,
            headers: { "X-Workspace-Access": "private" },
          }),
        ),
      ).rejects.toThrow("same origin");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.["x-workspace-access"]).toBeUndefined();
    } finally {
      await Promise.all([closeServer(api), closeServer(other)]);
    }
  });

  it("does not launch a second worker or disclose a bound credential on a denied separate probe", async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(401).end();
    });
    const port = await listen(server);
    try {
      const url = baseUrl(await fixture.claimPort());
      const acquire = configuredAcquirer(
        "local-probe",
        url,
        localService(port, { args: ["--version"] }),
      );
      const target = withOriginBoundLocalServiceHeaders({
        providerId: "local-probe",
        baseUrl: url,
        headers: { Authorization: "Bearer profile", "X-Api-Key": "private" },
      });
      expect(target.headers).toBeUndefined();
      await expect(acquire(target)).rejects.toThrow("same origin");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.authorization).toBeUndefined();
      expect(seen[0]?.["x-api-key"]).toBeUndefined();
    } finally {
      await closeServer(server);
    }
  });

  it("sends provider request headers on local service health probes", async () => {
    const port = await fixture.claimPort();
    const healthUrl = `http://127.0.0.1:${port}/v1/models`;
    const model = serviceModel(
      port,
      "local-auth",
      scriptService(
        port,
        `const http=require("http");http.createServer((req,res)=>{if(req.headers.authorization!=="Bearer health-secret"||req.headers["x-tenant"]!=="acme"){res.writeHead(401);res.end("unauthorized");return;}res.writeHead(200,{"content-type":"application/json"});res.end('{"ok":true}');}).listen(${port},"127.0.0.1");`,
        { healthUrl: undefined },
      ),
    );

    const sentinel = mintSecretSentinel("health-secret", { label: "local-health-probe" });
    const lease = await withSpawnReadyHealthProbe(() =>
      ensureModelProviderLocalService(model, {
        Authorization: `Bearer ${sentinel}`,
        "X-Tenant": "acme",
      }),
    );

    expectDefined(lease, "Expected local service lease");
    expect((await fetch(healthUrl)).status).toBe(401);
    expect(
      (
        await fetch(healthUrl, {
          headers: { Authorization: "Bearer health-secret", "X-Tenant": "acme" },
        })
      ).ok,
    ).toBe(true);
    lease?.release();
    await waitForProbeFailure(healthUrl);
  });

  it("rejects unknown sentinels before starting a local service", async () => {
    const port = await fixture.claimPort();
    const unknown = "oc-sent-v2.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.end";
    const model = serviceModel(port, "local-unknown-auth", {
      command: process.execPath,
      args: ["--version"],
      readyTimeoutMs: 1_000,
    });

    await expect(
      ensureModelProviderLocalService(model, { Authorization: `Bearer ${unknown}` }),
    ).rejects.toThrow(
      `Secret sentinel ${unknown} is not registered in this process; refusing to check local model provider health`,
    );
  });

  it("reconciles a healthy external process and cancels its health response body", async () => {
    let socketClosed = false;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.resume();
      socket.on("error", () => undefined);
      socket.on("close", () => {
        sockets.delete(socket);
        socketClosed = true;
      });
      socket.write(
        ["HTTP/1.1 200 OK", "Content-Type: application/json", "", '{"ok":true}'].join("\r\n"),
      );
    });
    const port = await listen(server);
    const reconcile = vi.fn(async () => undefined);
    const model = attachModelProviderRuntimePluginHandle(
      serviceModel(
        port,
        "local-body-cleanup",
        localService(port, { args: ["--version"], readyTimeoutMs: 1_000 }),
      ),
      { plugin: { reconcileLocalService: reconcile } } as never,
    );

    try {
      const lease = await ensureModelProviderLocalService(model);
      expect(lease).toBeDefined();
      expect(reconcile).toHaveBeenCalledOnce();
      lease?.release();
      await expect.poll(() => socketClosed, { timeout: 1000, interval: 20 }).toBe(true);
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      await closeServer(server);
    }
  });

  it("serializes concurrent chat and embedding starts with independent leases", async () => {
    const port = await fixture.claimPort();
    const healthUrl = `http://127.0.0.1:${port}/v1/models`;
    const startsPath = path.join(tempDirs.make("openclaw-local-service-"), "starts.txt");
    const service = scriptService(
      port,
      `const fs=require("node:fs");const http=require("node:http");fs.appendFileSync(${JSON.stringify(
        startsPath,
      )},"start\\n");setTimeout(()=>{const server=http.createServer((req,res)=>{res.writeHead(200,{"content-type":"application/json"});res.end('{"ok":true}');});server.listen(${port},"127.0.0.1");process.on("SIGTERM",()=>server.close(()=>process.exit(0)));},100);`,
    );
    const [chatLease, embeddingLease] = await withSpawnReadyHealthProbe(() =>
      Promise.all([
        ensureModelProviderLocalService(serviceModel(port, "local-concurrent", service)),
        ensureProviderLocalService(serviceTarget(port, "local-concurrent", service)),
      ]),
    );

    expect(chatLease).toBeDefined();
    expect(embeddingLease).toBeDefined();
    expect((await fetch(healthUrl)).ok).toBe(true);
    embeddingLease?.release();
    expect((await fetch(healthUrl)).ok).toBe(true);
    chatLease?.release();
    await waitForProbeFailure(healthUrl);
    const starts = (await fs.readFile(startsPath, "utf8")).trim().split("\n");
    expect(starts).toHaveLength(1);
  });

  it("keeps configured provider aliases on different local endpoints independent", async () => {
    const firstPort = await fixture.claimPort([0, 1]);
    const secondPort = firstPort + 1;
    const firstHealthUrl = `http://127.0.0.1:${firstPort}/v1/models`;
    const secondHealthUrl = `http://127.0.0.1:${secondPort}/v1/models`;
    const startsPath = path.join(tempDirs.make("openclaw-local-service-key-"), "starts.txt");
    const args = [
      "-e",
      `const fs=require("node:fs");const http=require("node:http");fs.appendFileSync(process.env.STARTS_PATH,process.env.LOCAL_SERVICE_PORT+"\\n");const server=http.createServer((req,res)=>{res.writeHead(200,{"content-type":"application/json"});res.end('{"ok":true}');});server.listen(Number(process.env.LOCAL_SERVICE_PORT),"127.0.0.1");process.on("SIGTERM",()=>server.close(()=>process.exit(0)));`,
    ];
    const makeService = (port: number) =>
      localService(port, {
        args,
        env: { LOCAL_SERVICE_PORT: String(port), STARTS_PATH: startsPath },
        healthUrl: undefined,
      });

    const leases = await withSpawnReadyHealthProbe(() =>
      Promise.all([
        ensureProviderLocalService(
          serviceTarget(firstPort, "ollama-spark", makeService(firstPort)),
        ),
        ensureProviderLocalService(
          serviceTarget(secondPort, "ollama-studio", makeService(secondPort)),
        ),
      ]),
    );

    expect((await fetch(firstHealthUrl)).ok).toBe(true);
    expect((await fetch(secondHealthUrl)).ok).toBe(true);
    for (const lease of leases) {
      lease?.release();
    }
    await Promise.all([waitForProbeFailure(firstHealthUrl), waitForProbeFailure(secondHealthUrl)]);
    const starts = (await fs.readFile(startsPath, "utf8")).trim().split("\n").toSorted();
    expect(starts).toEqual([String(firstPort), String(secondPort)].toSorted());
  });

  it("keeps a leased replacement alive when its predecessor's failed probe arrives late", async ({
    signal,
  }) => {
    const port = await fixture.claimPort();
    const service = scriptService(
      port,
      [
        "let healthy = true;",
        'require("node:http").createServer((req, res) => {',
        '  if (req.url === "/v1/unhealthy") healthy = false;',
        "  res.writeHead(healthy ? 200 : 503).end(String(process.pid));",
        `}).listen(${port}, "127.0.0.1");`,
      ].join("\n"),
      { idleStopMs: 0 },
    );
    const target = serviceTarget(port, "local-late-probe", service);
    const acquire = async () =>
      expectDefined(await ensureProviderLocalService(target, signal), "Expected service lease");
    const pidAt = async (endpoint: string) =>
      (await fetch(`${target.baseUrl}/${endpoint}`, { signal })).text();

    (await acquire()).release();
    const firstPid = await pidAt("unhealthy");
    const probed = createDeferredCore<number>();
    const deliver = createDeferredCore();
    const realFetch = globalThis.fetch;
    const probe = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (...args) => {
      const response = await realFetch(...args);
      probed.resolve(response.status);
      await deliver.promise;
      return response;
    });

    const late = acquire();
    try {
      expect(await withinTest(Promise.race([probed.promise, late]), signal)).toBe(503);
      const inUse = await acquire();
      try {
        const replacementPid = await pidAt("unhealthy");
        expect(replacementPid).not.toBe(firstPid);
        deliver.resolve();
        await late;
        expect(await pidAt("models")).toBe(replacementPid);
      } finally {
        inUse.release();
      }
    } finally {
      deliver.resolve();
      probe.mockRestore();
      (await late).release();
    }
  });

  it("restarts an OpenClaw-managed local service when its health endpoint is down", async () => {
    const port = await fixture.claimPort();
    const healthUrl = `http://127.0.0.1:${port}/v1/models`;
    const tempDir = tempDirs.make("openclaw-local-service-restart-");
    const startsPath = path.join(tempDir, "starts.txt");
    const statusPath = path.join(tempDir, "status.txt");
    const forkedPidPath = path.join(tempDir, "forked.pid");
    let firstForkedPid: number | undefined;
    const model = serviceModel(
      port,
      "local-restart",
      scriptService(
        port,
        `const fs=require("node:fs");const http=require("node:http");const {spawn}=require("node:child_process");const fork=spawn(process.execPath,["-e","setInterval(() => {}, 1000)"],{stdio:"ignore"});fs.writeFileSync(${JSON.stringify(
          forkedPidPath,
        )},String(fork.pid));fs.appendFileSync(${JSON.stringify(
          startsPath,
        )},"start\\n");fs.writeFileSync(${JSON.stringify(
          statusPath,
        )},"ok");const server=http.createServer((req,res)=>{const status=fs.readFileSync(${JSON.stringify(
          statusPath,
        )},"utf8");if(status.trim()!=="ok"){res.writeHead(503);res.end("not ready");return;}res.writeHead(200,{"content-type":"application/json"});res.end('{"ok":true}');});server.listen(${port},"127.0.0.1");process.on("SIGTERM",()=>server.close(()=>process.exit(0)));`,
        { idleStopMs: 0 },
      ),
    );

    try {
      const firstLease = await withSpawnReadyHealthProbe(() =>
        ensureModelProviderLocalService(model),
      );
      firstLease?.release();
      expect((await fetch(healthUrl)).ok).toBe(true);
      firstForkedPid = await readPidFile(forkedPidPath);

      await fs.writeFile(statusPath, "down", "utf8");
      expect((await fetch(healthUrl)).status).toBe(503);

      const secondLease = await ensureModelProviderLocalService(model);
      expect((await fetch(healthUrl)).ok).toBe(true);
      expect(isPidAlive(firstForkedPid)).toBe(false);
      expectDefined(secondLease, "Expected restarted local service lease").release();

      const starts = (await fs.readFile(startsPath, "utf8")).trim().split("\n");
      expect(starts).toHaveLength(2);

      await fs.writeFile(statusPath, "down", "utf8");
      const concurrentLeases = await Promise.all([
        ensureModelProviderLocalService(model),
        ensureModelProviderLocalService(model),
      ]);
      expect((await fetch(healthUrl)).ok).toBe(true);
      expect((await fs.readFile(startsPath, "utf8")).trim().split("\n")).toHaveLength(3);
      for (const lease of concurrentLeases) {
        expectDefined(lease, "Expected shared restart lease").release();
      }
    } finally {
      killPidIfAlive(firstForkedPid);
    }
  });

  it("keeps a busy local service alive for overlapping leases and restarts it once idle", async ({
    signal,
  }) => {
    const port = await fixture.claimPort();
    const healthUrl = `${baseUrl(port)}/models`;
    const tempDir = tempDirs.make("openclaw-local-service-busy-");
    const startsPath = path.join(tempDir, "starts.txt");
    const statusPath = path.join(tempDir, "status.txt");
    const service = scriptService(
      port,
      [
        `const fs=require("node:fs");const http=require("node:http");`,
        `fs.appendFileSync(${JSON.stringify(startsPath)},process.pid+"\\n");`,
        `fs.writeFileSync(${JSON.stringify(statusPath)},"ok");`,
        `let stream;`,
        `const server=http.createServer((req,res)=>{`,
        `  if(req.url==="/stream"){stream=res;res.write("first\\n");return;}`,
        `  if(req.url==="/finish"){stream.end("last\\n");res.end(String(process.pid));return;}`,
        `  res.statusCode=fs.readFileSync(${JSON.stringify(statusPath)},"utf8")==="ok"?200:503;`,
        `  res.end("health");`,
        `});`,
        `server.listen(${port},"127.0.0.1");`,
        `process.on("SIGTERM",()=>process.exit(0));`,
      ].join("\n"),
      { idleStopMs: 0 },
    );
    const model = serviceModel(port, "local-busy", service);
    const firstLease = expectDefined(
      await withSpawnReadyHealthProbe(() => ensureModelProviderLocalService(model)),
      "Expected first lease",
    );
    const firstPid = Number((await fs.readFile(startsPath, "utf8")).trim());
    const response = await fetch(`http://127.0.0.1:${port}/stream`, { signal });
    const reader = expectDefined(response.body, "Expected streaming response").getReader();
    onTestFinished(() => reader.cancel().catch(() => {}));
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first\n");

    await fs.writeFile(statusPath, "down");
    expect((await fetch(healthUrl, { signal })).status).toBe(503);
    const secondLease = expectDefined(
      await ensureProviderLocalService(serviceTarget(port, "local-busy", service)),
      "Expected overlapping lease",
    );
    expect((await fs.readFile(startsPath, "utf8")).trim().split("\n")).toEqual([String(firstPid)]);
    expect(isPidAlive(firstPid)).toBe(true);
    expect((await fetch(healthUrl, { signal })).status).toBe(503);
    const finished = await fetch(`http://127.0.0.1:${port}/finish`, { signal });
    expect(await finished.text()).toBe(String(firstPid));
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("last\n");
    expect((await reader.read()).done).toBe(true);

    firstLease.release();
    firstLease.release();
    const thirdLease = expectDefined(
      await ensureModelProviderLocalService(model),
      "Expected the second lease to keep protecting the busy service",
    );
    expect((await fs.readFile(startsPath, "utf8")).trim().split("\n")).toEqual([String(firstPid)]);
    secondLease.release();
    thirdLease.release();
    const restartedLease = expectDefined(
      await withSpawnReadyHealthProbe(() => ensureModelProviderLocalService(model)),
      "Expected restarted lease",
    );
    expect(isPidAlive(firstPid)).toBe(false);
    expect((await fs.readFile(startsPath, "utf8")).trim().split("\n")).toHaveLength(2);
    expect((await fetch(healthUrl, { signal })).ok).toBe(true);
    restartedLease.release();
  });

  it.each([
    [
      "The local exit server stopped (SIGTERM).\nTry starting it manually to see the error.",
      "process.kill(process.pid, 'SIGTERM')",
      true,
    ],
    [
      "The local exit server stopped during startup (exit code 17).\nServer output: startup-😀-failure",
      [
        `const bytes=Buffer.from("startup-😀-failure","utf8");`,
        `const split=Buffer.byteLength("startup-","utf8")+2;`,
        `process.stderr.write(bytes.subarray(0,split));`,
        `setTimeout(()=>process.stderr.write(bytes.subarray(split),()=>process.exit(17)),75);`,
      ].join(""),
      false,
    ],
  ] as const)(
    "reports startup exit with %s before readiness timeout",
    async (exit, script, modelRoute) => {
      const port = await fixture.claimPort();
      const service = { command: process.execPath, args: ["-e", script], readyTimeoutMs: 60_000 };
      const startedAt = Date.now();
      await expect(
        modelRoute
          ? ensureModelProviderLocalService(serviceModel(port, "local-exit", service))
          : ensureProviderLocalService(serviceTarget(port, "local-exit", service)),
      ).rejects.toThrow(exit);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    },
  );

  it("does not keep one-shot hosts alive through diagnostic pipes", async ({ signal }) => {
    const port = await fixture.claimPort();
    const servicePidPath = path.join(tempDirs.make("openclaw-local-service-unref-"), "service.pid");
    const target = serviceTarget(port, "local-unref", {
      command: process.execPath,
      args: [
        "-e",
        `const http=require("node:http");const server=http.createServer((req,res)=>{res.writeHead(200);res.end("ok");});server.listen(${port},"127.0.0.1");setInterval(()=>process.stderr.write("tick\\\\n"),10);`,
      ],
      readyTimeoutMs: 5000,
    });
    const script = [
      `const lease = await ensureProviderLocalService(target);`,
      `const [diagnostics] = getManagedProviderLocalServiceDiagnosticsForTest();`,
      `if (Buffer.byteLength(diagnostics.stderrTail) > 8192) throw new Error("unbounded runtime output");`,
      `await fs.promises.writeFile(${JSON.stringify(servicePidPath)}, String(diagnostics.pid));`,
      `lease?.release();`,
    ].join("\n");
    await verifyOneShotExit(target, script, servicePidPath, signal);
  });

  it("does not keep failed one-shot hosts alive through diagnostic pipes", async () => {
    const port = await fixture.claimPort();
    const servicePidPath = path.join(
      tempDirs.make("openclaw-local-service-failed-unref-"),
      "service.pid",
    );
    const failedServiceReadyTimeoutMs = 60_000;
    const serviceScript = [
      `const fs=require("node:fs");`,
      `fs.writeFileSync(${JSON.stringify(servicePidPath)},String(process.pid));`,
      `process.on("SIGTERM",()=>{});`,
      `setInterval(()=>process.stderr.write("tick\\n"),10);`,
    ].join("");
    const target = serviceTarget(port, "local-failed-unref", {
      command: process.execPath,
      args: ["-e", serviceScript],
      readyTimeoutMs: failedServiceReadyTimeoutMs,
    });
    const script = [
      `const realNow = performance.now.bind(performance);`,
      `const realSetTimeout = globalThis.setTimeout.bind(globalThis);`,
      `let clockOffsetMs = 0;`,
      `performance.now = () => realNow() + clockOffsetMs;`,
      `globalThis.setTimeout = (callback, delay, ...args) => {`,
      `  if (clockOffsetMs === 0 && fs.existsSync(${JSON.stringify(servicePidPath)})) {`,
      `    return realSetTimeout(() => {`,
      `      clockOffsetMs = ${failedServiceReadyTimeoutMs + 1};`,
      `      globalThis.setTimeout = realSetTimeout;`,
      `      callback(...args);`,
      `    }, 0);`,
      `  }`,
      `  return realSetTimeout(callback, delay, ...args);`,
      `};`,
      `try {`,
      `  await ensureProviderLocalService(target);`,
      `} catch (error) {`,
      `  if (!(error instanceof Error) || !error.message.includes("did not become ready")) throw error;`,
      `}`,
      `if (clockOffsetMs === 0) throw new Error("test clock did not advance");`,
    ].join("\n");
    await verifyOneShotExit(target, script, servicePidPath);
  });

  it("honors request aborts while waiting for local service readiness", async () => {
    const port = await fixture.claimPort();
    const healthUrl = `http://127.0.0.1:${port}/v1/models`;
    const controller = new AbortController();
    const target = serviceTarget(
      port,
      "local-abort",
      scriptService(
        port,
        `const http=require("node:http");setTimeout(()=>{const server=http.createServer((req,res)=>{res.writeHead(200,{"content-type":"application/json"});res.end('{"ok":true}');});server.listen(${port},"127.0.0.1");process.on("SIGTERM",()=>server.close(()=>process.exit(0)));},2000);`,
        { readyTimeoutMs: 60_000 },
      ),
    );

    const startedAt = Date.now();
    const abortTimer = setTimeout(() => controller.abort(new Error("request aborted")), 100);
    abortTimer.unref?.();

    await expect(ensureProviderLocalService(target, controller.signal)).rejects.toThrow(
      "request aborted",
    );
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    await waitForProbeFailure(healthUrl);
  });

  it("reports only bounded redacted startup diagnostics", async () => {
    const port = await fixture.claimPort();
    const diagnosticSecret = "local-service-diagnostic-secret";
    const inheritedDiagnosticSecret = "inherited-local-service-diagnostic-secret";
    const headerDiagnosticSecret = "header-local-service-diagnostic-secret";
    const argumentDiagnosticSecret = "argument-local-service-diagnostic-secret";
    let startupError: Error | undefined;
    vi.stubEnv("INHERITED_DIAGNOSTIC_TOKEN", inheritedDiagnosticSecret);
    const service = localService(port, {
      args: [
        "-e",
        `const http=require("node:http");const noise="x".repeat(9000);const server=http.createServer((req,res)=>{process.stderr.write(noise+" "+process.env.DIAGNOSTIC_SECRET+" "+process.env.INHERITED_DIAGNOSTIC_TOKEN+" "+process.argv[1]+" "+req.headers.authorization);res.writeHead(503,{"connection":"close"});res.end("not ready");server.close();setTimeout(()=>process.exit(17),20);});server.listen(${port},"127.0.0.1");`,
        argumentDiagnosticSecret,
      ],
      env: { DIAGNOSTIC_SECRET: diagnosticSecret },
    });

    try {
      await ensureProviderLocalService({
        ...serviceTarget(port, "local-diagnostics", service),
        headers: { Authorization: `Bearer ${headerDiagnosticSecret}` },
      });
    } catch (error) {
      startupError = error instanceof Error ? error : new Error(String(error));
    }

    expect(startupError?.message).toContain(
      "The local diagnostics server stopped during startup (exit code 17).",
    );
    expect(startupError?.message).toContain("[redacted]");
    expect(startupError?.message).not.toContain(diagnosticSecret);
    expect(startupError?.message).not.toContain(inheritedDiagnosticSecret);
    expect(startupError?.message).not.toContain(headerDiagnosticSecret);
    expect(startupError?.message).not.toContain(argumentDiagnosticSecret);
    expect(Buffer.byteLength(startupError?.message ?? "")).toBeLessThanOrEqual(8 * 1024 + 256);
    expect(getManagedProviderLocalServiceDiagnosticsForTest()).toEqual([]);
  });

  describe("request headers in local service diagnostics", () => {
    beforeEach(() => {
      const registrySnapshot = captureSecretRedactionRegistrySnapshot();
      installSecretRedactionRegistrySnapshot({ values: [] });
      onTestFinished(() => installSecretRedactionRegistrySnapshot(registrySnapshot));
    });

    const sdkOs =
      new Map([
        ["android", "Android"],
        ["darwin", "MacOS"],
        ["freebsd", "FreeBSD"],
        ["ios", "iOS"],
        ["linux", "Linux"],
        ["openbsd", "OpenBSD"],
        ["win32", "Windows"],
      ]).get(process.platform) ?? `Other:${process.platform}`;
    const sdkArch = new Set(["x32", "x64", "arm", "arm64"]).has(process.arch)
      ? process.arch
      : `other:${process.arch}`;
    const sdkHeaders = {
      "X-Stainless-Arch": sdkArch,
      "x-stainless-lang": "js",
      "X-Stainless-OS": sdkOs,
      "x-stainless-retry-count": "0",
      "x-stainless-runtime": "node",
    };
    const sdkPlatformLine = `SDK platform: ${sdkOs} ${sdkArch} node`;
    const bearer = "synthetic-local-service-bearer";
    const authHeaders = { Authorization: `Bearer ${bearer}` };
    const diagnosticLines = "port: 8080\nfailed to load model config.json";
    const configuredOs = "synthetic-local-service-os";
    const configuredHeaders = { "X-Stainless-OS": configuredOs };
    const shortOs = "q7Zp4";
    const shortOsHeaders = { "X-Stainless-OS": shortOs };

    it.each<{
      name: string;
      modelHeaders: Record<string, string> | undefined;
      probeHeaders: Record<string, string>;
      stderr: string;
      expected: string;
      hidden: string[];
    }>([
      {
        name: "matching SDK header values and a bearer credential",
        modelHeaders: {},
        probeHeaders: { ...sdkHeaders, ...authHeaders },
        stderr: `${diagnosticLines}\nechoed bearer: ${bearer}`,
        expected: `${diagnosticLines}\nechoed bearer: [redacted]`,
        hidden: [bearer],
      },
      {
        name: "matching SDK header values also present in model headers",
        modelHeaders: sdkHeaders,
        probeHeaders: sdkHeaders,
        stderr: `${diagnosticLines}\n${sdkPlatformLine}`,
        expected: `${diagnosticLines}\n${sdkPlatformLine}`,
        hidden: [],
      },
      {
        name: "a configured SDK header name and a bearer credential",
        modelHeaders: configuredHeaders,
        probeHeaders: { ...sdkHeaders, ...authHeaders, ...configuredHeaders },
        stderr: `echoed OS: ${configuredOs}\nechoed bearer: ${bearer}`,
        expected: "echoed OS: [redacted]\nechoed bearer: [redacted]",
        hidden: [configuredOs, bearer],
      },
      {
        name: "a short runtime OS override absent from model headers",
        modelHeaders: undefined,
        probeHeaders: shortOsHeaders,
        stderr: `echoed OS: ${shortOs}`,
        expected: "echoed OS: [redacted]",
        hidden: [shortOs],
      },
    ])(
      "reports startup stderr with $name",
      async ({ modelHeaders, probeHeaders, stderr, expected, hidden }) => {
        const port = await fixture.claimPort();
        const service = scriptService(
          port,
          `process.stderr.write(${JSON.stringify(stderr + "\n")}, () => process.exit(17));`,
        );
        const model = {
          ...serviceModel(port, "local-header-startup", service),
          headers: modelHeaders,
        };
        const startup = ensureModelProviderLocalService(model, probeHeaders);
        const error: unknown = await startup.catch((caught: unknown) => caught);

        if (!(error instanceof Error)) {
          throw new Error("Expected local service startup to fail");
        }
        expect(error.message).toContain("stopped during startup (exit code 17).");
        expect.soft(error.message).toContain(`Server output: ${expected}`);
        for (const value of hidden) {
          expect.soft(error.message).not.toContain(value);
        }
      },
    );

    function diagnosticService(port: number) {
      return scriptService(
        port,
        [
          `let healthHeaders = {};`,
          `require("node:http").createServer((req, res) => {`,
          `  if (req.url === "/v1/models") healthHeaders = req.headers;`,
          `  if (req.url === "/v1/diagnostics") {`,
          `    const bearer = healthHeaders.authorization?.slice("Bearer ".length) ?? "absent";`,
          `    const os = healthHeaders["x-stainless-os"] ?? "absent";`,
          `    process.stderr.write(${JSON.stringify(diagnosticLines + "\n")} +`,
          `      "echoed OS: " + os + "\\nechoed bearer: " + bearer + "\\n");`,
          `  }`,
          `  res.end(healthHeaders["x-stainless-retry-count"] ?? "absent");`,
          `}).listen(${port}, "127.0.0.1");`,
        ].join("\n"),
      );
    }

    async function readLeaseTail(port: number, lease: ProviderLocalServiceLease): Promise<string> {
      const response = await fetch(`${baseUrl(port)}/diagnostics`);
      expect(response.ok).toBe(true);
      await response.text();
      const readTail = () => getLocalServiceDiagnosticTail(lease);
      await expect.poll(readTail, { timeout: 2_000 }).toMatch(/echoed bearer: [^\n]+\n/u);
      return readTail();
    }

    it("preserves stderr context and redacts the bearer credential on a ready lease", async () => {
      const port = await fixture.claimPort();
      const model = {
        ...serviceModel(port, "local-header-lease", diagnosticService(port)),
        headers: {},
      };
      const lease = expectDefined(
        await withSpawnReadyHealthProbe(() =>
          ensureModelProviderLocalService(model, { ...sdkHeaders, ...authHeaders }),
        ),
        "Expected a ready lease",
      );
      onTestFinished(lease.release);

      const tail = await readLeaseTail(port, lease);
      expect.soft(tail).toContain(`${diagnosticLines}\n`);
      expect(tail).toContain("echoed bearer: [redacted]\n");
      expect(tail).not.toContain(bearer);
    });

    it.each([
      { name: "configured", modelHeaders: shortOsHeaders },
      { name: "runtime", modelHeaders: undefined },
    ])("redacts a short $name credential supplied by a reused lease", async ({ modelHeaders }) => {
      const port = await fixture.claimPort();
      const model = {
        ...serviceModel(port, "local-header-lease", diagnosticService(port)),
        headers: {},
      };
      const first = expectDefined(
        await withSpawnReadyHealthProbe(() => ensureModelProviderLocalService(model)),
        "Expected an initial lease without credentials",
      );
      onTestFinished(first.release);

      const lease = expectDefined(
        await ensureModelProviderLocalService(
          { ...model, headers: modelHeaders },
          { ...authHeaders, ...shortOsHeaders },
        ),
        "Expected a reused lease with credentials",
      );
      onTestFinished(lease.release);

      const tail = await readLeaseTail(port, lease);
      expect(tail).not.toContain(shortOs);
      expect(tail).toContain("echoed OS: ***\n");
      expect(tail).not.toContain("echoed bearer: absent\n");
      expect(tail).not.toContain(bearer);
    });

    it("registers a runtime OS override when the owned service lease is issued", async () => {
      const port = await fixture.claimPort();
      const model = { ...serviceModel(port, "local-header-registry"), headers: undefined };
      const runtimeOs = "synthetic-os-value";
      const probeHeaders = { "X-Stainless-OS": runtimeOs };
      expect(isSecretValueRegisteredForRedaction(runtimeOs)).toBe(false);

      const lease = expectDefined(
        await withSpawnReadyHealthProbe(() => ensureModelProviderLocalService(model, probeHeaders)),
        "Expected a ready lease",
      );
      onTestFinished(lease.release);

      expect(isSecretValueRegisteredForRedaction(runtimeOs)).toBe(true);
    });

    it("sends SDK retry metadata on the health probe", async () => {
      const port = await fixture.claimPort();
      const model = {
        ...serviceModel(port, "local-header-health", diagnosticService(port)),
        headers: {},
      };
      const lease = expectDefined(
        await withSpawnReadyHealthProbe(() => ensureModelProviderLocalService(model, sdkHeaders)),
        "Expected a ready lease",
      );
      onTestFinished(lease.release);

      const response = await fetch(`${baseUrl(port)}/observed-retry-count`);
      expect(await response.text()).toBe("0");
    });
  });

  it("does not spawn a local service after its last startup caller aborts", async () => {
    const pidPath = path.join(tempDirs.make("openclaw-local-service-abort-"), "child.pid");
    const controller = new AbortController();
    let probeCount = 0;
    let childPid: number | undefined;
    const server = http.createServer((_request, response) => {
      probeCount += 1;
      response.writeHead(503, { "content-type": "text/plain" });
      response.end("not ready");
    });
    const port = await listen(server);
    const healthUrl = `http://127.0.0.1:${port}/v1/models`;
    const model = serviceModel(port, "local-abort-before-spawn", {
      command: process.execPath,
      args: [
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(pidPath)},String(process.pid));setInterval(()=>{},1000);`,
      ],
      healthUrl,
      readyTimeoutMs: 60_000,
    });
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      const response = await realFetch(...args);
      if (response.status === 503 && !controller.signal.aborted) {
        controller.abort(new Error("request aborted after unhealthy probe"));
      }
      return response;
    });

    try {
      await expect(
        ensureModelProviderLocalService(model, undefined, controller.signal),
      ).rejects.toThrow("request aborted after unhealthy probe");
      await waitForProcessTick(200);
      childPid = await readPidFile(pidPath).catch(() => undefined);

      expect(probeCount).toBe(1);
      expect(childPid).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      childPid ??= await readPidFile(pidPath).catch(() => undefined);
      killPidIfAlive(childPid);
      await closeServer(server);
    }
  });
});
