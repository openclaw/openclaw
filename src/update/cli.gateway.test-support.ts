import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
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
      let tokenReads = 0;
      vi.spyOn(resolveStore, "resolveStoreRefs").mockImplementation(async () => {
        tokenReads++;
        if (restartDispatched) {
          throw new Error("Restart has exclusive state custody");
        }
        return new Map([[refId, token]]);
      });
      wss.on("connection", (ws) => {
        ws.on("message", (data) => {
          const { id, method, params } = parseMinimalGatewayRequestFrame(data);
          if (!id || !method) {
            return;
          }
          if (method === "connect") {
            tokens.push(params?.auth?.token);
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

  it.for(["steady", "restart", "stalled read"] as const)(
    "reuses progress sockets and prepared auth while following an update (%s)",
    async (scenario, { signal }) => {
      const sockets: WebSocket[] = [];
      const closed = new Map<WebSocket, Promise<unknown[]>>();
      let running: UpdateRunRecord;
      const restartMethod = scenario === "restart" ? "gateway.restart.request" : "update.run";
      const recovers = scenario !== "steady";
      await withWireGateway(
        {
          restartMethod,
          handleRequest: ({ method, ws, id }) => {
            if (method !== "update.runs.get") {
              return false;
            }
            sockets.push(ws);
            if (!closed.has(ws)) {
              closed.set(ws, once(ws, "close"));
            }
            if (recovers && sockets.length === 3) {
              if (scenario === "restart") {
                ws.close(1012, "Gateway restarting");
              }
            } else if (sockets.length < (recovers ? 5 : 3)) {
              sendMinimalGatewayResponse(ws, id, { run: running });
            } else {
              return false;
            }
            return true;
          },
        },
        async (peer) => {
          running = { ...peer.output, status: "running", phase: "staging" };
          await peer.update(scenario === "stalled read" ? { timeoutMs: 30_000 } : {});
          await withinTest(Promise.all(closed.values()), signal);
          expect(peer.requests).toEqual([restartMethod, ...sockets.map(() => "update.runs.get")]);
          expect(sockets).toHaveLength(recovers ? 5 : 3);
          expect(new Set(sockets.slice(0, 3)).size).toBe(1);
          if (recovers) {
            expect(sockets[3]).not.toBe(sockets[0]);
            expect(sockets[4]).toBe(sockets[3]);
          }
          if (scenario !== "stalled read") {
            expect(peer.receipts[0]?.params).not.toHaveProperty("timeoutMs");
          }
          expect(peer.tokens).toEqual(Array(recovers ? 3 : 2).fill("wire-test-token"));
          expect(peer.tokenReads()).toBe(1);
          expect(peer.json).toEqual([peer.output]);
          expect(process.exitCode).toBe(0);
        },
      );
    },
  );

  it(
    "keeps one progress socket across more than ten seconds of polling",
    { timeout: 25_000 },
    async ({ signal }) => {
      const sockets = new Set<WebSocket>();
      const closed = new Map<WebSocket, Promise<unknown[]>>();
      let running: UpdateRunRecord;
      let polls = 0;
      await withWireGateway(
        {
          handleRequest: (request) => {
            if (request.method !== "update.runs.get") {
              return false;
            }
            sockets.add(request.ws);
            if (!closed.has(request.ws)) {
              closed.set(request.ws, once(request.ws, "close"));
            }
            polls++;
            if (polls < 7) {
              sendMinimalGatewayResponse(request.ws, request.id, { run: running });
              return true;
            }
            return false;
          },
        },
        async (peer) => {
          running = { ...peer.output, status: "running", phase: "staging" };
          await peer.update({ timeoutMs: 20_000 });
          await withinTest(Promise.all(closed.values()), signal);
          expect(polls).toBe(7);
          expect(sockets.size).toBe(1);
          expect(peer.requests).toEqual(["update.run", ...Array(7).fill("update.runs.get")]);
          expect(peer.tokens).toEqual(Array(2).fill("wire-test-token"));
          expect(peer.tokenReads()).toBe(1);
          expect(peer.json).toEqual([peer.output]);
          expect(process.exitCode).toBe(0);
        },
      );
    },
  );

  it(
    "reconnects when the first progress read stalls past ten seconds",
    { timeout: 30_000 },
    async ({ signal }) => {
      const sockets: WebSocket[] = [];
      const closed = new Map<WebSocket, Promise<unknown[]>>();
      let held: WireRequest | undefined;
      await withWireGateway(
        {
          handleRequest: (request) => {
            if (request.method !== "update.runs.get") {
              return false;
            }
            sockets.push(request.ws);
            if (!closed.has(request.ws)) {
              closed.set(request.ws, once(request.ws, "close"));
            }
            if (sockets.length === 1) {
              held = request;
              return true;
            }
            return false;
          },
        },
        async (peer) => {
          try {
            await peer.update({ timeoutMs: 30_000 });
            await withinTest(Promise.all(closed.values()), signal);
            expect(sockets).toHaveLength(2);
            expect(sockets[0]).not.toBe(sockets[1]);
            expect(peer.requests).toEqual(["update.run", "update.runs.get", "update.runs.get"]);
            expect(peer.receipts[1]?.params).not.toHaveProperty("timeoutMs");
            expect(peer.tokens).toEqual(Array(3).fill("wire-test-token"));
            expect(peer.tokenReads()).toBe(1);
            expect(peer.json).toEqual([peer.output]);
            expect(process.exitCode).toBe(0);
          } finally {
            if (held?.ws.readyState === WebSocket.OPEN) {
              sendMinimalGatewayResponse(held.ws, held.id, { run: peer.output });
            }
          }
        },
      );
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
    await withWireGateway({}, async (peer) => {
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
        const polls = peer.requests.length;
        await sleep(100);
        expect(peer.requests).toHaveLength(polls);
        expect(log.mock.calls.flat().join("\n")).not.toContain("OpenClaw updated");
      } finally {
        peer.output.status = "succeeded";
        await update.catch(() => undefined);
      }
    });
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
              const { wait } = await withinTest(registered.promise, signal);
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
    async (json) => {
      await withWireGateway(
        {
          handleRequest: (request) => {
            if (request.method !== "update.runs.get") {
              return false;
            }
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
          expect(context().createRun).not.toHaveBeenCalled();
          expect(context().prepared).toEqual([]);
        },
      );
    },
  );
}
