/** Gateway health endpoint integration tests. */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, test, vi } from "vitest";
import { writeConfigFile } from "../config/config.js";
import * as gatewayCrash from "../infra/gateway-crash.js";
import { drainSystemEvents } from "../infra/system-events.js";
import type { SystemPresence } from "../infra/system-presence.js";
import { readHttp } from "./control-ui-fixture.test-support.js";
import { startGatewayServerHarness, type GatewayServerHarness } from "./server.e2e-ws-harness.js";
import { installGatewayTestHooks, onceMessage, rpcReq } from "./test-helpers.js";

// mock-isolation: Health/presence coverage keeps the auto-reply graph in the dedicated restart-sentinel suite.
vi.mock("./server-restart-sentinel.js", () => ({
  recoverPendingProducedSessionDeliveries: vi.fn(async () => undefined),
}));

const presenceTimeout = { timeout: 6_000 };

let harness: GatewayServerHarness;

installGatewayTestHooks({
  scope: "suite",
  setup: async () => {
    const workspace = path.join(
      expectDefined(process.env.OPENCLAW_STATE_DIR, "gateway fixture state directory"),
      "workspace",
    );
    await writeConfigFile({ agents: { defaults: { workspace } } });
    harness = await startGatewayServerHarness();
  },
  cleanup: async () => {
    await harness?.close();
  },
});

test("binds the direct local startup observation to the WebSocket hello boot ID", async ({
  signal,
}) => {
  await harness.server.startupSettled;
  const { ws, hello } = await harness.openClient();
  try {
    const url = `http://127.0.0.1:${harness.port}/startupz`;
    const headers = { "x-openclaw-startup-boot-id": "1" };
    const response = await readHttp(url, { headers, signal });
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const body = response.json() as { gatewayBootId?: string };
    expect(body).toMatchObject({
      ok: true,
      status: "started",
      gatewayBootId: expect.stringMatching(/\S/),
    });
    expect(hello).toHaveProperty("server.bootId", body.gatewayBootId);
    const plain = await readHttp(url, { signal });
    expect(plain.status).toBe(200);
    expect(plain.json()).not.toHaveProperty("gatewayBootId");
    const foreignHost = await readHttp(url, {
      headers: { ...headers, host: "gateway.example.test" },
      signal,
    });
    expect(foreignHost.status).toBe(200);
    expect(foreignHost.json()).not.toHaveProperty("gatewayBootId");
  } finally {
    ws.close();
  }
});

test("health and status keep a predecessor crash visible after recovery", async () => {
  const recentCrashes = [
    { bootId: "previous-run", pid: 42, startedAtMs: 1_000, detectedAtMs: 3_000, signal: "SIGSEGV" },
  ];
  const snapshot = vi.spyOn(gatewayCrash, "getGatewayRecentCrashes").mockReturnValue(recentCrashes);
  const { ws } = await harness.openClient();
  try {
    for (const method of ["health", "health", "status"]) {
      expect(await rpcReq(ws, method, {})).toMatchObject({ ok: true, payload: { recentCrashes } });
    }
  } finally {
    ws.close();
    snapshot.mockRestore();
  }
});

test(
  "queues meaningful node presence changes without noisy refreshes",
  presenceTimeout,
  async () => {
    const { ws } = await harness.openClient();

    const instanceId = `presence-beacon-${randomUUID()}`;
    const sessionKey = `agent:main:presence-${randomUUID()}`;
    const text =
      "Node: Relay-Host (10.0.0.9) · app 2.1.0 · last input 7s ago · mode ui · reason periodic";
    type PresenceEvent = {
      type: string;
      event?: string;
      payload?: { presence: SystemPresence[] };
    };
    const beacon = async (
      overrides: { ip?: string; lastInputSeconds?: number },
      expectedIdle = overrides.lastInputSeconds ?? 7,
    ) => {
      const ip = overrides.ip ?? "10.0.0.9";
      const eventP = onceMessage<PresenceEvent>(
        ws,
        (frame) =>
          frame.type === "event" &&
          frame.event === "presence" &&
          (frame.payload?.presence.some(
            (row) =>
              row.instanceId === instanceId &&
              row.ip === ip &&
              row.lastInputSeconds === expectedIdle,
          ) ??
            false),
      );
      const [response, event] = await Promise.all([
        rpcReq(ws, "system-event", { text, instanceId, sessionKey, ...overrides }),
        eventP,
      ]);
      expect(response).toMatchObject({ ok: true, payload: { ok: true } });
      const rows = event.payload?.presence.filter((row) => row.instanceId === instanceId);
      expect(rows).toHaveLength(1);
    };

    try {
      await beacon({});
      expect(drainSystemEvents(sessionKey)).toEqual([
        "Node: Relay-Host (10.0.0.9) · app 2.1.0 · mode ui",
      ]);

      // Consuming the first event clears queue dedupe; it cannot hide a noisy refresh.
      await beacon({ lastInputSeconds: 11 });
      expect(drainSystemEvents(sessionKey)).toEqual([]);

      await beacon({ ip: "10.0.0.10", lastInputSeconds: 12.5 }, 12);
      expect(drainSystemEvents(sessionKey)).toEqual(["Node: Relay-Host (10.0.0.10)"]);

      const fresh = await harness.openClient();
      fresh.ws.close();
      expect(fresh.hello).toMatchObject({
        snapshot: {
          presence: expect.arrayContaining([
            expect.objectContaining({ instanceId, lastInputSeconds: 12 }),
          ]),
        },
      });
    } finally {
      drainSystemEvents(sessionKey);
      ws.close();
    }
  },
);
