import { afterEach, expect, test, vi } from "vitest";
import {
  GATEWAY_SERVER_CAPS,
  type HelloOk,
} from "../../packages/gateway-protocol/src/schema/frames.js";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { HostStatsHistory } from "./host-stats-history.js";
import {
  connectOk,
  connectReq,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
} from "./test-helpers.js";

const switches = vi.hoisted(() => ({ portals: true, nodes: true }));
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

test.each([
  { portals: true, nodes: true },
  { portals: false, nodes: true },
  { portals: true, nodes: false },
  { portals: false, nodes: false },
])("Gateway startup with portals=$portals and nodes=$nodes", ({ portals, nodes }) =>
  fixture.run(async () => {
    vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", "1");
    const snapshot = await runNodeScript(
      [
        "--import",
        new URL("../../scripts/tsx.mjs", import.meta.url).href,
        "--input-type=module",
        "--eval",
        `import assert from "node:assert/strict";
import { gatewaySubsystems } from ${JSON.stringify(new URL("../infra/gateway-subsystems.ts", import.meta.url).href)};
process.env.OPENCLAW_DISABLE_PORTALS = process.env.OPENCLAW_DISABLE_PORTALS === "1" ? "0" : "1";
process.env.OPENCLAW_DISABLE_NODES = process.env.OPENCLAW_DISABLE_NODES === "true" ? "0" : "1";
assert(Object.isFrozen(gatewaySubsystems));
process.stdout.write(JSON.stringify(gatewaySubsystems));`,
      ],
      {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TSX_DISABLE_CACHE: "1",
        OPENCLAW_DISABLE_PORTALS: portals ? undefined : "1",
        OPENCLAW_DISABLE_NODES: nodes ? undefined : "true",
      },
      5_000,
    );
    expect(snapshot.error, snapshot.stderr).toBeUndefined();
    expect(snapshot.status, snapshot.stderr).toBe(0);
    expect(snapshot.stdout).toBe(JSON.stringify({ portals, nodes }));
    Object.assign(switches, { portals, nodes });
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
        expect(features.methods.includes(method), method).toBe(nodes);
      }
      for (const method of ["portal.open", "portal.list", "portal.close"]) {
        expect(features.methods.includes(method), method).toBe(portals);
      }
      const sessionKey = `agent:main:preview-${portals}-${nodes}`;
      expect(
        await rpcReq(ws, "sessions.create", { key: sessionKey, agentId: "main" }),
      ).toMatchObject({ ok: true });
      for (const [method, args] of [
        ["portal.session.open", { port: 3000 }],
        ["portal.session.list", {}],
        ["portal.session.close", { id: "test-portal" }],
      ] as const) {
        expect.soft(features.methods.includes(method), method).toBe(portals && nodes);
        if (!portals || !nodes) {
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
        nodes,
      );
      expect(
        features.capabilities?.includes(GATEWAY_SERVER_CAPS.NODE_HOST_STATS_PURGEABLE_DISK),
      ).toBe(nodes);
      expect(features.capabilities?.includes(GATEWAY_SERVER_CAPS.NODE_WORKER_PORTAL_STREAM)).toBe(
        nodes && portals,
      );
      expect(features.events.includes("node.presence")).toBe(nodes);
      expect(features.events.includes("portal.changed")).toBe(portals);
      expect((await rpcReq(ws, "node.list", {})).ok).toBe(nodes);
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
      if (!nodes) {
        expect(await rpcReq(ws, "push.test", { nodeId: "test-node" })).toMatchObject({
          ok: false,
          error: { message: "unknown method: push.test" },
        });
        const companion = await gateway.openWs();
        expect(
          await connectReq(companion, { role: "node", scopes: [], prePairDevice: false }),
        ).toMatchObject({
          ok: false,
          error: { message: "Paired nodes disabled by gateway operator" },
        });
        companion.close();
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
