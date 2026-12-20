import { afterEach, expect, test, vi } from "vitest";
import {
  GATEWAY_SERVER_CAPS,
  type HelloOk,
} from "../../packages/gateway-protocol/src/schema/frames.js";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { resolveGatewaySubsystems } from "../infra/gateway-subsystems.js";
import { HostStatsHistory } from "./host-stats-history.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
} from "./test-helpers.js";

const switches = vi.hoisted(() => ({ portals: true }));
vi.mock(import("../infra/gateway-subsystems.js"), async (original) => ({
  ...(await original()),
  gatewaySubsystems: switches,
}));

installGatewayTestHooks({ scope: "suite" });
const fixture = createFixtureLifetime();
afterEach(async () => {
  await fixture.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test.each([true, false])("Gateway startup with portals=%s", (portals) =>
  fixture.run(async () => {
    vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", "1");
    const startup = resolveGatewaySubsystems(portals ? {} : { OPENCLAW_DISABLE_PORTALS: "1" });
    expect(Object.isFrozen(startup)).toBe(true);
    Object.assign(switches, startup);
    const sampling = vi.spyOn(HostStatsHistory.prototype, "startGatewaySampling");
    const gateway = await createGatewaySuiteHarness();
    try {
      await gateway.server.startupSettled;
      const ws = await gateway.openWs();
      const { features } = (await connectOk(ws)) as HelloOk;
      expect(features.methods).toEqual(
        expect.arrayContaining([
          "chat.send",
          "terminal.list",
          "device.pair.list",
          "systems.history",
        ]),
      );
      for (const method of [
        "node.list",
        "node.invoke",
        "node.pair.approve",
        "exec.approvals.node.set",
        "skills.bins",
      ]) {
        expect(features.methods.includes(method), method).toBe(true);
      }
      for (const method of ["portal.open", "portal.list", "portal.close"]) {
        expect(features.methods.includes(method), method).toBe(portals);
      }
      const sessionKey = `agent:main:preview-${portals}`;
      expect(
        await rpcReq(ws, "sessions.create", { key: sessionKey, agentId: "main" }),
      ).toMatchObject({ ok: true });
      for (const [method, args] of [
        ["portal.session.open", { port: 3000 }],
        ["portal.session.list", {}],
        ["portal.session.close", { id: "test-portal" }],
      ] as const) {
        expect.soft(features.methods.includes(method), method).toBe(portals);
        if (!portals) {
          const result = await rpcReq(ws, method, {
            sessionKey,
            agentId: "main",
            environmentId: "test-worker",
            ...args,
          });
          expect.soft(result).toMatchObject({
            ok: false,
            error: { message: `unknown method: ${method}` },
          });
        }
      }
      expect(features.capabilities?.includes(GATEWAY_SERVER_CAPS.NODE_HOST_STATS_DETAILS)).toBe(
        true,
      );
      expect(features.capabilities?.includes(GATEWAY_SERVER_CAPS.NODE_WORKER_PORTAL_STREAM)).toBe(
        portals,
      );
      expect(features.events.includes("node.presence")).toBe(true);
      expect(features.events.includes("portal.changed")).toBe(portals);
      expect((await rpcReq(ws, "node.list", {})).ok).toBe(true);
      expect((await rpcReq(ws, "portal.list", {})).ok).toBe(portals);
      expect((await rpcReq(ws, "device.pair.list", {})).ok).toBe(true);
      if (portals) {
        const opened = await rpcReq<{ id: string }>(ws, "portal.open", { port: 3000 });
        expect(opened).toMatchObject({ ok: true, payload: { id: expect.any(String) } });
        const id = opened.payload?.id;
        expect(await rpcReq(ws, "portal.list", {})).toMatchObject({
          ok: true,
          payload: { portals: expect.arrayContaining([expect.objectContaining({ id })]) },
        });
        expect(await rpcReq(ws, "portal.close", { id })).toMatchObject({
          ok: true,
          payload: { closed: true },
        });
      } else {
        expect(await rpcReq(ws, "portal.open", { port: 3000 })).toMatchObject({
          ok: false,
          error: { message: "unknown method: portal.open" },
        });
      }
      expect.soft(sampling).toHaveBeenCalledTimes(1);
      await expect
        .poll(() => rpcReq(ws, "systems.history", {}))
        .toMatchObject({
          ok: true,
          payload: {
            gateway: expect.arrayContaining([
              expect.objectContaining({ memoryTotalBytes: expect.any(Number) }),
            ]),
            nodes: [],
          },
        });
      ws.close();
    } finally {
      await fixture.verifyCleanup(() => gateway.close());
    }
  }),
);
