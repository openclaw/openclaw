import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { createDeferred, nextEventLoopTurn, withinTest } from "../../test/helpers/promise.js";
import { waitForFast } from "../../test/helpers/vitest-wait.js";
import { formatCliJsonFailure } from "../cli/failure-output.js";
import { waitForSignalExitBarriers } from "../cli/signal-exit-barrier.js";
import {
  buildMinimalGatewayHelloOkPayload,
  closeMinimalGatewayServer,
  parseMinimalGatewayRequestFrame,
  sendMinimalGatewayConnectChallenge,
  sendMinimalGatewayResponse,
} from "../gateway/minimal-gateway.test-helpers.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { createUpdateRunRecordFixture } from "../infra/update-run-record.test-support.js";
import { defaultRuntime } from "../runtime.js";
import * as resolveStore from "../secrets/resolve-store.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import type { TempHomeEnv } from "../test-utils/temp-home.js";
import { VERSION } from "../version.js";
import { runReleaseUpdateCli, type ReleaseUpdateOptions } from "./cli.js";
import * as installationIdentity from "./installation-identity.js";
import { resolvePrefix } from "./store.js";

type GatewayTestContext = {
  home: TempHomeEnv;
  root: string;
  localRun: Pick<UpdateRunRecord, "status" | "phase" | "origin">;
  useWireGateway: { enabled: boolean };
  createRun: unknown;
  prepared: unknown[];
};

export function registerReleaseUpdateGatewayTests(context: () => GatewayTestContext) {
  type WireRequest = {
    ws: WebSocket;
    id: string;
    method: string;
    params: ReturnType<typeof parseMinimalGatewayRequestFrame>["params"];
  };

  async function withWireGateway(
    options: {
      restartMethod?: "update.run" | "gateway.restart.request";
      handleConnect?: (request: WireRequest) => boolean;
      handleRequest?: (request: WireRequest) => boolean;
      supportsConsent?: () => boolean;
    },
    run: (peer: {
      update: (options?: Partial<ReleaseUpdateOptions>) => ReturnType<typeof runReleaseUpdateCli>;
      runId: string;
      output: UpdateRunRecord;
      requests: string[];
      receipts: Array<Pick<WireRequest, "method" | "params">>;
      tokens: Array<string | undefined>;
      json: unknown[];
      connections: () => number;
      tokenReads: () => number;
      releaseCustody: () => void;
    }) => Promise<void>,
  ) {
    const restartMethod = options.restartMethod ?? "update.run";
    const { home, root, localRun, useWireGateway } = context();
    useWireGateway.enabled = true;
    vi.spyOn(installationIdentity, "checkUpdateInstallationSlot").mockResolvedValue();
    const tag = restartMethod === "gateway.restart.request" ? VERSION : undefined;
    const updateOptions = { json: true, restart: true, runningRoot: root, tag, yes: true };
    if (tag) {
      localRun.status = "running";
      localRun.phase = "activating";
    }
    const { claim, listener, releaseListener } = await reserveTestPortListener({
      offsets: [0],
      createListener: createServer,
    });
    const wss = new WebSocketServer({ server: listener });
    try {
      const configPath = path.join(home.home, "openclaw.json");
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
      const refId = "GATEWAY_TEST_TOKEN";
      const token = "wire-test-token";
      await fs.writeFile(
        configPath,
        JSON.stringify({
          gateway: {
            port: claim.port,
            auth: { mode: "token", token: { source: "store", provider: "default", id: refId } },
          },
        }),
      );
      const runId = tag ? "run-cli" : "run-wire";
      const output = createUpdateRunRecordFixture(runId, { status: "succeeded" });
      const json: unknown[] = [];
      vi.spyOn(defaultRuntime, "writeJson").mockImplementation((record) => {
        json.push(record);
      });
      const requests: string[] = [];
      const receipts: Array<Pick<WireRequest, "method" | "params">> = [];
      const tokens: Array<string | undefined> = [];
      let restartDispatched = false;
      let connections = 0;
      let tokenReads = 0;
      vi.spyOn(resolveStore, "resolveStoreRefs").mockImplementation(async () => {
        tokenReads++;
        if (restartDispatched) {
          throw new Error("Restart has exclusive state custody");
        }
        return new Map([[refId, token]]);
      });
      wss.on("connection", (ws) => {
        connections++;
        ws.on("message", (data) => {
          const { id, method, params } = parseMinimalGatewayRequestFrame(data);
          if (!id || !method) {
            return;
          }
          if (method === "connect") {
            tokens.push(params?.auth?.token);
            if (options.handleConnect?.({ ws, id, method, params })) {
              return;
            }
            const hello = buildMinimalGatewayHelloOkPayload();
            Object.assign(hello.features, {
              capabilities: options.supportsConsent?.()
                ? [GATEWAY_SERVER_CAPS.UPDATE_RUN_CONSENT_IDENTITY]
                : [],
            });
            sendMinimalGatewayResponse(ws, id, hello);
          } else {
            requests.push(method);
            receipts.push({ method, params });
            if (method === restartMethod) {
              restartDispatched = true;
            }
            if (options.handleRequest?.({ ws, id, method, params })) {
              return;
            }
            if (method === restartMethod) {
              sendMinimalGatewayResponse(ws, id, { ok: true, runId });
            } else if (method === "update.runs.get") {
              sendMinimalGatewayResponse(ws, id, { run: params?.runId === runId ? output : null });
            }
          }
        });
        sendMinimalGatewayConnectChallenge(ws);
      });

      await run({
        update: (overrides) => runReleaseUpdateCli({ ...updateOptions, ...overrides }),
        runId,
        output,
        requests,
        receipts,
        tokens,
        json,
        connections: () => connections,
        tokenReads: () => tokenReads,
        releaseCustody: () => {
          restartDispatched = false;
        },
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await closeMinimalGatewayServer(wss);
      await releaseListener();
      await claim.release();
    }
  }

  it.each(["update.run", "gateway.restart.request"] as const)(
    "follows %s without reading the Gateway token store after restart dispatch",
    async (restartMethod) => {
      await withWireGateway({ restartMethod }, async (peer) => {
        await peer.update();
        expect(peer.requests).toEqual([restartMethod, "update.runs.get"]);
        expect(peer.receipts[0]?.params).not.toHaveProperty("timeoutMs");
        expect(peer.tokens).toEqual(["wire-test-token", "wire-test-token"]);
        expect(peer.tokenReads()).toBe(1);
        expect(peer.json).toEqual([peer.output]);
        expect(process.exitCode).toBe(0);
      });
    },
  );

  it("follows the Gateway run when its acknowledgement takes more than 30 seconds", async ({
    signal,
  }) => {
    let held: WireRequest | undefined;
    await withWireGateway(
      {
        handleRequest: (request) => {
          if (request.method === "update.run") {
            held = request;
            return true;
          }
          return false;
        },
      },
      async (peer) => {
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        let completed = false;
        const settled = Promise.allSettled([peer.update({ timeoutMs: 60_000 })]).finally(() => {
          completed = true;
        });
        try {
          await waitForFast(() => expect(held).toBeDefined());
          await vi.advanceTimersByTimeAsync(31_000);
          if (held!.ws.readyState === WebSocket.OPEN) {
            sendMinimalGatewayResponse(held!.ws, held!.id, { ok: true, runId: peer.runId });
          }
          await waitForFast(() => expect(completed).toBe(true));
          expect(await withinTest(settled, signal)).toEqual([
            { status: "fulfilled", value: undefined },
          ]);
          expect(peer.requests).toEqual(["update.run", "update.runs.get"]);
          expect(peer.json).toEqual([peer.output]);
          expect(process.exitCode).toBe(0);
          expect(context().createRun).not.toHaveBeenCalled();
          expect(context().prepared).toEqual([]);
        } finally {
          if (held?.ws.readyState === WebSocket.OPEN) {
            sendMinimalGatewayResponse(held.ws, held.id, { ok: true, runId: peer.runId });
          }
          await vi.advanceTimersByTimeAsync(60_000);
          await settled;
        }
      },
    );
  });

  it("stops following a Gateway-owned update when the CLI is interrupted", async ({ signal }) => {
    const statusClosed = createDeferred();
    await withWireGateway(
      {
        handleRequest: (request) => {
          if (request.method === "update.runs.get") {
            request.ws.once("close", () => statusClosed.resolve());
          }
          return false;
        },
      },
      async (peer) => {
        peer.output.status = "running";
        peer.output.phase = "validating";
        const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
        const update = peer.update({ json: false });
        try {
          await waitForFast(() => expect(peer.requests).toContain("update.runs.get"));
          await withinTest(waitForSignalExitBarriers(), signal);
          const outcome = await Promise.race([
            update.then(
              () => "finished",
              (error: unknown) => String(error),
            ),
            sleep(1_000).then(() => "still following"),
          ]);
          expect(outcome).toBe(
            `Error: Update ${peer.runId} keeps running in the Gateway. Run openclaw update status to see the result.`,
          );
          await withinTest(statusClosed.promise, signal);
          const polls = peer.requests.length;
          await sleep(100);
          expect(peer.requests).toHaveLength(polls);
          expect(log.mock.calls.flat().join("\n")).not.toContain("OpenClaw updated");
        } finally {
          peer.output.status = "succeeded";
          await update.catch(() => undefined);
        }
      },
    );
  });

  it("does not start a local update when the dispatched Gateway request loses its connection", async () => {
    await withWireGateway(
      {
        handleRequest: (request) => {
          if (request.method === "update.run") {
            request.ws.close();
            return true;
          }
          return false;
        },
      },
      async (peer) => {
        await expect(peer.update()).rejects.toThrow(
          "The update did not finish in time. Run `openclaw update status` to see it.",
        );
        expect(peer.requests).toEqual(["update.run"]);
        expect(peer.json).toEqual([]);
        expect(context().createRun).not.toHaveBeenCalled();
        expect(context().prepared).toEqual([]);
      },
    );
  });

  it.for([
    { scenario: "acknowledgement", json: true },
    { scenario: "status", json: true },
    { scenario: "poll delay", json: true },
    { scenario: "first status", json: true },
    { scenario: "first status", json: false },
  ] as const)(
    "keeps the overall Gateway update budget during $scenario (json=$json)",
    async ({ scenario, json }, { signal }) => {
      const heldClosed = createDeferred();
      let held: WireRequest | undefined;
      let statusRequests = 0;
      let running: UpdateRunRecord;
      await withWireGateway(
        {
          handleRequest: (request) => {
            if (request.method === "update.runs.get") {
              statusRequests++;
              if (scenario === "status" && statusRequests === 1) {
                sendMinimalGatewayResponse(request.ws, request.id, { run: running });
                return true;
              }
            }
            if (
              (scenario === "acknowledgement" && request.method === "update.run") ||
              (scenario !== "acknowledgement" && request.method === "update.runs.get")
            ) {
              held = request;
              request.ws.once("close", () => heldClosed.resolve());
              return true;
            }
            return false;
          },
        },
        async (peer) => {
          const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
          const errorOutput = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
          running = { ...peer.output, status: "running", phase: "staging", finishedAtMs: null };
          vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
          const deadline = Date.now() + 5_000;
          const settled = Promise.allSettled([peer.update({ json, timeoutMs: 5_000 })]);
          try {
            await waitForFast(
              () => expect(held, "Gateway received the held request").toBeDefined(),
              { timeout: deadline - Date.now() },
            );
            const request = held!;
            if (scenario === "poll delay") {
              await vi.advanceTimersByTimeAsync(Math.max(0, deadline - Date.now() - 1_000));
              const registered = createDeferred<{ wait: Promise<unknown> }>();
              vi.mocked(sleep).mockImplementationOnce((delay, value) => {
                const wait = new Promise((resolve) => {
                  globalThis.setTimeout(resolve, delay, value);
                });
                registered.resolve({ wait });
                return wait;
              });
              sendMinimalGatewayResponse(request.ws, request.id, { run: running });
              await nextEventLoopTurn();
              await vi.advanceTimersByTimeAsync(0);
              const { wait } = await withinTest(registered.promise, signal);
              expect(request.ws.readyState).toBe(WebSocket.OPEN);
              await vi.advanceTimersByTimeAsync(Math.max(0, deadline - Date.now()));
              expect(
                await Promise.race([wait, Promise.resolve("pending")]),
                "polling wait settled at the update deadline",
              ).toBeUndefined();
            }
            await vi.advanceTimersByTimeAsync(Math.max(0, deadline - Date.now()));
            const [outcome] = await withinTest(settled, signal);
            const error = outcome.status === "rejected" ? outcome.reason : undefined;
            await withinTest(heldClosed.promise, signal);
            if (scenario === "acknowledgement") {
              expect(error).toBeInstanceOf(Error);
              expect(String(error)).toMatch(/did not finish|timeout/i);
              expect(formatCliJsonFailure(error)).not.toHaveProperty("runId");
            } else {
              expect(outcome).toEqual({ status: "fulfilled", value: undefined });
              if (scenario === "first status") {
                if (json) {
                  expect(peer.json).toEqual([{ status: "unknown", runId: peer.runId }]);
                } else {
                  expect(log).toHaveBeenCalledWith(`Update run: ${peer.runId}`);
                  expect(errorOutput).toHaveBeenCalledWith(
                    expect.stringContaining("openclaw update status"),
                  );
                }
              } else {
                expect(peer.json).toEqual([running]);
              }
              expect(process.exitCode).toBe(1);
            }
            expect(peer.requests).toEqual([
              "update.run",
              ...(scenario === "acknowledgement" ? [] : ["update.runs.get"]),
              ...(scenario === "status" ? ["update.runs.get"] : []),
            ]);
            expect(peer.tokenReads()).toBe(1);
            expect(context().createRun).not.toHaveBeenCalled();
            expect(context().prepared).toEqual([]);
          } finally {
            if (held?.ws.readyState === WebSocket.OPEN) {
              sendMinimalGatewayResponse(
                held.ws,
                held.id,
                held.method === "update.run"
                  ? { ok: true, runId: peer.runId }
                  : { run: peer.output },
              );
            }
            await vi.advanceTimersByTimeAsync(30_000);
            await settled;
            vi.mocked(sleep).mockReset();
          }
        },
      );
    },
  );

  it.for(["remaining", "expired", "acknowledged"] as const)(
    "keeps the capability consent deadline and receipt (%s)",
    async (scenario, { signal }) => {
      let updates = 0;
      let status: WireRequest | undefined;
      let retry: WireRequest | undefined;
      let retryStatus: WireRequest | undefined;
      const retryRunId = "run-consent";
      const statusClosed = createDeferred();
      const retryStatusClosed = createDeferred();
      await withWireGateway(
        {
          supportsConsent: () => updates > 0,
          handleRequest: (request) => {
            if (request.method === "update.run" && ++updates === 2) {
              retry = request;
              if (scenario === "acknowledged") {
                sendMinimalGatewayResponse(request.ws, request.id, { ok: true, runId: retryRunId });
              }
              return true;
            }
            if (request.method === "update.runs.get") {
              if (updates === 2) {
                retryStatus = request;
                request.ws.once("close", () => retryStatusClosed.resolve());
              } else {
                status = request;
                request.ws.once("close", () => statusClosed.resolve());
              }
              return true;
            }
            return false;
          },
        },
        async (peer) => {
          peer.output.origin.nextAction = "Run `openclaw update --accept-capabilities`.";
          vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
          const deadline = Date.now() + 5_000;
          vi.spyOn(defaultRuntime, "log").mockImplementation((line) => {
            if (scenario === "expired" && line === "finished: finished") {
              vi.setSystemTime(deadline);
            }
          });
          const settled = Promise.allSettled([
            peer.update({
              json: scenario === "acknowledged",
              acceptCapabilities: true,
              timeoutMs: 5_000,
            }),
          ]);
          try {
            await waitForFast(() => expect(status).toBeDefined());
            await vi.advanceTimersByTimeAsync(Math.max(0, deadline - Date.now() - 2_500));
            peer.releaseCustody();
            sendMinimalGatewayResponse(status!.ws, status!.id, { run: peer.output });
            await withinTest(statusClosed.promise, signal);
            if (scenario !== "expired") {
              await waitForFast(() => expect(retry).toBeDefined());
              expect(retry?.params).toEqual(
                expect.objectContaining({
                  acceptCapabilities: true,
                  timeoutMs: expect.any(Number),
                }),
              );
              expect(retry?.params?.timeoutMs).toBeGreaterThan(0);
              expect(retry?.params?.timeoutMs).toBeLessThanOrEqual(2_500);
              if (scenario === "acknowledged") {
                await waitForFast(() => expect(retryStatus).toBeDefined());
                expect(retryStatus?.params?.runId).toBe(retryRunId);
              }
              await vi.advanceTimersByTimeAsync(Math.max(0, deadline - Date.now()));
            }
            const [outcome] = await withinTest(settled, signal);
            if (scenario === "acknowledged") {
              expect(outcome).toEqual({ status: "fulfilled", value: undefined });
              expect(peer.json).toEqual([{ status: "unknown", runId: retryRunId }]);
              expect(process.exitCode).toBe(1);
              await withinTest(retryStatusClosed.promise, signal);
            } else {
              const error = outcome.status === "rejected" ? outcome.reason : undefined;
              expect(String(error)).toContain("Capability consent could not be confirmed");
              expect(String(error)).toContain("openclaw update status` before retrying");
            }
            expect(peer.requests).toEqual([
              "update.run",
              "update.runs.get",
              ...(scenario !== "expired" ? ["update.run"] : []),
              ...(scenario === "acknowledged" ? ["update.runs.get"] : []),
            ]);
            expect(peer.tokenReads()).toBe(scenario === "expired" ? 1 : 2);
            expect(context().createRun).not.toHaveBeenCalled();
            expect(context().prepared).toEqual([]);
          } finally {
            if (status?.ws.readyState === WebSocket.OPEN) {
              sendMinimalGatewayResponse(status.ws, status.id, { run: peer.output });
            }
            if (retry?.ws.readyState === WebSocket.OPEN) {
              sendMinimalGatewayResponse(retry.ws, retry.id, { ok: true, runId: peer.runId });
            }
            if (retryStatus?.ws.readyState === WebSocket.OPEN) {
              sendMinimalGatewayResponse(retryStatus.ws, retryStatus.id, {
                run: { ...peer.output, runId: retryRunId },
              });
            }
            await vi.advanceTimersByTimeAsync(30_000);
            await settled;
          }
        },
      );
    },
  );

  it.for([true, false])(
    "retains the acknowledged run after a fatal status error (json=%s)",
    async (json, { signal }) => {
      const statusClosed = createDeferred();
      await withWireGateway(
        {
          handleRequest: (request) => {
            if (request.method !== "update.runs.get") {
              return false;
            }
            request.ws.once("close", () => statusClosed.resolve());
            request.ws.send(
              JSON.stringify({
                type: "res",
                id: request.id,
                ok: false,
                error: { code: "INVALID_REQUEST", message: "Status lookup refused" },
              }),
            );
            return true;
          },
        },
        async (peer) => {
          const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
          const [outcome] = await Promise.allSettled([peer.update({ json })]);
          const error = outcome.status === "rejected" ? outcome.reason : undefined;
          await withinTest(statusClosed.promise, signal);
          expect(error).toMatchObject({ gatewayCode: "INVALID_REQUEST" });
          expect(String(error)).toContain("Status lookup refused");
          if (json) {
            expect(formatCliJsonFailure(error)).toMatchObject({
              ok: false,
              runId: peer.runId,
              origin: "gateway",
            });
            expect(peer.json).toEqual([]);
          } else {
            expect(log).toHaveBeenCalledWith(`Update run: ${peer.runId}`);
          }
          expect(peer.requests).toEqual(["update.run", "update.runs.get"]);
          expect(peer.connections()).toBe(2);
          expect(context().createRun).not.toHaveBeenCalled();
          expect(context().prepared).toEqual([]);
        },
      );
    },
  );

  it("reuses one WebSocket across repeated running polls until completion", async ({ signal }) => {
    const statusSockets: WebSocket[] = [];
    const statusClosed = createDeferred();
    let polls = 0;
    await withWireGateway(
      {
        handleRequest: (request) => {
          if (request.method !== "update.runs.get") {
            return false;
          }
          polls++;
          if (polls === 1) {
            request.ws.once("close", () => statusClosed.resolve());
          }
          statusSockets.push(request.ws);
          return false;
        },
      },
      async (peer) => {
        const running = { ...peer.output, status: "running" as const, phase: "staging" as const };
        vi.mocked(sleep).mockImplementation(async () => {
          if (polls >= 3) {
            peer.output.status = "succeeded";
            peer.output.phase = "finished";
          }
        });
        try {
          Object.assign(peer.output, running);
          await peer.update();
          await withinTest(statusClosed.promise, signal);
          expect(polls).toBe(4);
          expect(new Set(statusSockets).size).toBe(1);
          expect(peer.connections()).toBe(2);
          expect(peer.tokenReads()).toBe(1);
          expect(peer.json).toEqual([peer.output]);
          expect(process.exitCode).toBe(0);
        } finally {
          vi.mocked(sleep).mockReset();
        }
      },
    );
  });

  it.for(["mid-request", "idle"] as const)(
    "reconnects once after a %s socket drop and reuses the replacement socket",
    async (dropMode, { signal }) => {
      const statusSockets: WebSocket[] = [];
      const firstClosed = createDeferred();
      const secondClosed = createDeferred();
      const enteredSleep = createDeferred();
      const releaseSleep = createDeferred();
      let polls = 0;
      await withWireGateway(
        {
          handleRequest: (request) => {
            if (request.method !== "update.runs.get") {
              return false;
            }
            polls++;
            statusSockets.push(request.ws);
            if (polls === 1) {
              request.ws.once("close", () => firstClosed.resolve());
              sendMinimalGatewayResponse(request.ws, request.id, {
                run: createUpdateRunRecordFixture("run-wire", {
                  status: "running",
                  phase: "staging",
                  finishedAtMs: null,
                }),
              });
              return true;
            }
            if (dropMode === "mid-request" && polls === 2) {
              request.ws.close(1012, "restarting");
              return true;
            }
            if (
              (dropMode === "mid-request" && polls === 3) ||
              (dropMode === "idle" && polls === 2)
            ) {
              request.ws.once("close", () => secondClosed.resolve());
              sendMinimalGatewayResponse(request.ws, request.id, {
                run: createUpdateRunRecordFixture("run-wire", {
                  status: "running",
                  phase: "activating",
                  finishedAtMs: null,
                }),
              });
              return true;
            }
            return false;
          },
        },
        async (peer) => {
          let sleepCalls = 0;
          vi.mocked(sleep).mockImplementation(async () => {
            sleepCalls++;
            if (dropMode === "idle" && sleepCalls === 1) {
              enteredSleep.resolve();
              await releaseSleep.promise;
            }
          });
          try {
            const run = peer.update();
            if (dropMode === "idle") {
              await withinTest(enteredSleep.promise, signal);
              statusSockets[0]?.close(1012, "restarting");
              await withinTest(firstClosed.promise, signal);
              await nextEventLoopTurn();
              releaseSleep.resolve();
            }
            await withinTest(run, signal);
            await withinTest(firstClosed.promise, signal);
            await withinTest(secondClosed.promise, signal);
            expect(peer.connections()).toBe(3);
            expect(peer.tokenReads()).toBe(1);
            expect(new Set(statusSockets).size).toBe(2);
            expect(statusSockets.at(-1)).toBe(statusSockets.at(-2));
            expect(peer.json).toEqual([peer.output]);
            expect(process.exitCode).toBe(0);
          } finally {
            releaseSleep.resolve();
            vi.mocked(sleep).mockReset();
          }
        },
      );
    },
  );

  it("keeps the WebSocket open across null runs and retryable restart RPC errors", async ({
    signal,
  }) => {
    const statusSockets: WebSocket[] = [];
    const statusClosed = createDeferred();
    let polls = 0;
    await withWireGateway(
      {
        handleRequest: (request) => {
          if (request.method !== "update.runs.get") {
            return false;
          }
          polls++;
          if (polls === 1) {
            request.ws.once("close", () => statusClosed.resolve());
          }
          statusSockets.push(request.ws);
          if (polls === 1) {
            sendMinimalGatewayResponse(request.ws, request.id, { run: null });
            return true;
          }
          if (polls === 2) {
            request.ws.send(
              JSON.stringify({
                type: "res",
                id: request.id,
                ok: false,
                error: {
                  code: "UNAVAILABLE",
                  retryable: true,
                  message: "Gateway websocket admission closed",
                },
              }),
            );
            return true;
          }
          if (polls === 3) {
            request.ws.send(
              JSON.stringify({
                type: "res",
                id: request.id,
                ok: false,
                error: {
                  code: "UNAVAILABLE",
                  retryable: false,
                  message: "AbortError: agent run aborted for restart: code=OPENCLAW_RESTART_ABORT",
                },
              }),
            );
            return true;
          }
          return false;
        },
      },
      async (peer) => {
        vi.mocked(sleep).mockImplementation(async () => {});
        try {
          await peer.update();
          await withinTest(statusClosed.promise, signal);
          expect(polls).toBe(4);
          expect(new Set(statusSockets).size).toBe(1);
          expect(peer.connections()).toBe(2);
          expect(peer.tokenReads()).toBe(1);
          expect(peer.json).toEqual([peer.output]);
          expect(process.exitCode).toBe(0);
        } finally {
          vi.mocked(sleep).mockReset();
        }
      },
    );
  });

  it("stops following and closes the reused socket when the preparer exited", async ({
    signal,
  }) => {
    const owner = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await once(owner, "exit");
    const statusClosed = createDeferred();
    let polls = 0;
    await withWireGateway(
      {
        handleRequest: (request) => {
          if (request.method !== "update.runs.get") {
            return false;
          }
          polls++;
          if (polls === 1) {
            request.ws.once("close", () => statusClosed.resolve());
            sendMinimalGatewayResponse(request.ws, request.id, {
              run: createUpdateRunRecordFixture("run-wire", {
                status: "running",
                phase: "staging",
                finishedAtMs: null,
              }),
            });
            return true;
          }
          request.ws.close(1012, "gone");
          return true;
        },
      },
      async (peer) => {
        const lock = path.join(resolvePrefix(), "releases", ".update.lock");
        await fs.mkdir(path.dirname(lock), { recursive: true });
        await fs.writeFile(
          lock,
          JSON.stringify({
            runId: peer.runId,
            pid: owner.pid,
            startedAt: Date.now(),
            deadlineMs: 60_000,
          }),
        );
        vi.mocked(sleep).mockImplementation(async () => {});
        try {
          await expect(peer.update()).rejects.toThrow(
            `The Gateway exited while preparing update ${peer.runId}.`,
          );
          await withinTest(statusClosed.promise, signal);
          expect(polls).toBe(2);
          expect(peer.connections()).toBe(2);
        } finally {
          vi.mocked(sleep).mockReset();
        }
      },
    );
  });

  it.for(["first", "reused"] as const)(
    "drops a wedged socket after the 10s per-poll timeout (%s poll) and reconnects",
    async (mode, { signal }) => {
      const firstClosed = createDeferred();
      const secondClosed = createDeferred();
      const hung = createDeferred();
      const firstSleep = createDeferred();
      const retrySleep = createDeferred();
      let polls = 0;
      let firstWs: WebSocket | undefined;
      await withWireGateway(
        {
          handleRequest: (request) => {
            if (request.method !== "update.runs.get") {
              return false;
            }
            polls++;
            if (mode === "reused" && polls === 1) {
              firstWs = request.ws;
              request.ws.once("close", () => firstClosed.resolve());
              sendMinimalGatewayResponse(request.ws, request.id, {
                run: createUpdateRunRecordFixture("run-wire", {
                  status: "running",
                  phase: "staging",
                  finishedAtMs: null,
                }),
              });
              return true;
            }
            if ((mode === "first" && polls === 1) || (mode === "reused" && polls === 2)) {
              if (mode === "reused") {
                expect(request.ws).toBe(firstWs);
              }
              firstWs = request.ws;
              if (mode === "first") {
                request.ws.once("close", () => firstClosed.resolve());
              }
              hung.resolve();
              return true;
            }
            request.ws.once("close", () => secondClosed.resolve());
            return false;
          },
        },
        async (peer) => {
          vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
          let sleeps = 0;
          vi.mocked(sleep).mockImplementation(async (delay) => {
            sleeps++;
            await new Promise((resolve) => {
              globalThis.setTimeout(resolve, delay);
              if (mode === "reused" && sleeps === 1) {
                firstSleep.resolve();
              } else if (
                (mode === "first" && sleeps === 1) ||
                (mode === "reused" && sleeps === 2)
              ) {
                retrySleep.resolve();
              }
            });
          });
          let completed = false;
          const settled = Promise.allSettled([peer.update({ timeoutMs: 60_000 })]).finally(() => {
            completed = true;
          });
          let firstSleepSeen = false;
          let hungSeen = false;
          let retrySleepSeen = false;
          void firstSleep.promise.then(() => {
            firstSleepSeen = true;
          });
          void hung.promise.then(() => {
            hungSeen = true;
          });
          void retrySleep.promise.then(() => {
            retrySleepSeen = true;
          });
          try {
            if (mode === "reused") {
              await waitForFast(() => expect(firstSleepSeen).toBe(true));
              await vi.advanceTimersByTimeAsync(2_000);
            }
            await waitForFast(() => expect(hungSeen).toBe(true));
            await vi.advanceTimersByTimeAsync(10_000);
            await withinTest(firstClosed.promise, signal);
            expect(firstWs?.readyState).not.toBe(WebSocket.OPEN);
            await waitForFast(() => expect(retrySleepSeen).toBe(true));
            await vi.advanceTimersByTimeAsync(2_000);
            await waitForFast(() => expect(completed).toBe(true));
            const [outcome] = await withinTest(settled, signal);
            expect(outcome).toEqual({ status: "fulfilled", value: undefined });
            await withinTest(secondClosed.promise, signal);
            expect(peer.connections()).toBe(3);
            expect(peer.tokenReads()).toBe(1);
            expect(peer.json).toEqual([peer.output]);
            expect(process.exitCode).toBe(0);
          } finally {
            await vi.advanceTimersByTimeAsync(60_000);
            await settled;
            vi.mocked(sleep).mockReset();
          }
        },
      );
    },
  );

  it("closes the socket cleanly when interrupted during handshake before onHelloOk", async ({
    signal,
  }) => {
    let connectCount = 0;
    const handshakeSeen = createDeferred();
    const handshakeClosed = createDeferred();
    await withWireGateway(
      {
        handleConnect: (request) => {
          connectCount++;
          if (connectCount === 2) {
            request.ws.once("close", () => handshakeClosed.resolve());
            handshakeSeen.resolve();
            return true;
          }
          return false;
        },
      },
      async (peer) => {
        const update = peer.update({ json: false });
        try {
          await withinTest(handshakeSeen.promise, signal);
          await withinTest(waitForSignalExitBarriers(), signal);
          const outcome = await update.then(
            () => "finished",
            (error: unknown) => String(error),
          );
          expect(outcome).toContain("keeps running");
          await withinTest(handshakeClosed.promise, signal);
          expect(peer.connections()).toBe(2);
        } finally {
          await update.catch(() => undefined);
        }
      },
    );
  });

  it("does not deadlock on a same-tick status response and immediate close", async ({ signal }) => {
    const firstClosed = createDeferred();
    const secondClosed = createDeferred();
    let firstWs: WebSocket | undefined;
    let polls = 0;
    await withWireGateway(
      {
        handleRequest: (request) => {
          if (request.method !== "update.runs.get") {
            return false;
          }
          polls++;
          if (polls === 1) {
            firstWs = request.ws;
            request.ws.once("close", () => firstClosed.resolve());
            sendMinimalGatewayResponse(request.ws, request.id, {
              run: createUpdateRunRecordFixture("run-wire", {
                status: "running",
                phase: "staging",
                finishedAtMs: null,
              }),
            });
            request.ws.close(1012, "restarting");
            return true;
          }
          if (request.ws === firstWs) {
            return true;
          }
          request.ws.once("close", () => secondClosed.resolve());
          return false;
        },
      },
      async (peer) => {
        vi.mocked(sleep).mockImplementation(async () => {});
        try {
          await withinTest(peer.update(), signal);
          await withinTest(firstClosed.promise, signal);
          await withinTest(secondClosed.promise, signal);
          expect(polls).toBeGreaterThanOrEqual(2);
          expect(polls).toBeLessThanOrEqual(3);
          expect(peer.connections()).toBe(3);
          expect(peer.tokenReads()).toBe(1);
          expect(peer.json).toEqual([peer.output]);
          expect(process.exitCode).toBe(0);
        } finally {
          vi.mocked(sleep).mockReset();
        }
      },
    );
  });
}
