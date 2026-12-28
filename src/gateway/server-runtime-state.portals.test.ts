import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import * as portals from "./portals/portal-service.js";
import { createPreparedReadinessFixture } from "./server/readiness.test-support.js";
import { createGatewayRuntimeStateForTest } from "./test-helpers.server-runtime-state.js";

const switches = vi.hoisted(() => ({ portals: true, nodes: true }));
vi.mock(import("../infra/gateway-subsystems.js"), async (original) => ({
  ...(await original()),
  gatewaySubsystems: switches,
}));

vi.mock("../infra/tailscale.js", () => ({ claimTailscaleServePort: vi.fn() }));

const runtimes: Array<Awaited<ReturnType<typeof createGatewayRuntimeStateForTest>>> = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    await runtime.portalService.closeAll();
    await Promise.all(
      runtime.httpServers.map(
        (server) =>
          new Promise<void>((resolve) => {
            if (!server.listening) {
              resolve();
              return;
            }
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
    runtime.wss.close();
  }
});

async function status(port: number, host: string, path: string) {
  return await new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode ?? 0));
    });
    req.once("error", reject);
    req.end();
  });
}

describe("Gateway portal ingress startup", () => {
  it("leaves ingress and permanent routes inactive and refuses even a later direct open", async () => {
    const create = vi.spyOn(portals, "createGatewayPortalService");
    switches.portals = false;
    try {
      const runtime = await createGatewayRuntimeStateForTest(undefined, {
        cfg: {
          gateway: {
            portals: {
              ingress: { domain: "previews.example.net", port: 0 },
              permanent: { notes: { port: 3000 } },
            },
          },
        },
      });
      runtimes.push(runtime);
      await runtime.startListening();
      runtime.startPermanentPortals(vi.fn());
      expect(runtime.portalService.list()).toEqual([]);
      switches.portals = true;
      const onClose = vi.fn();
      await expect(runtime.portalService.open({ targetPort: 3000, onClose })).rejects.toThrow(
        "portals unavailable",
      );
      expect(onClose).toHaveBeenCalledOnce();
      expect(create).not.toHaveBeenCalled();
    } finally {
      switches.portals = true;
      create.mockRestore();
    }
  });

  it("rejects the first open after shutdown without starting the portal service", async () => {
    const create = vi.spyOn(portals, "createGatewayPortalService");
    try {
      const runtime = await createGatewayRuntimeStateForTest();
      runtimes.push(runtime);
      await runtime.portalService.closeAll();
      const onClose = vi.fn();
      await expect(runtime.portalService.open({ targetPort: 3000, onClose })).rejects.toThrow(
        "portals unavailable",
      );
      expect(onClose).toHaveBeenCalledOnce();
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
  });

  it("allocates unconfigured portals only on first open and never after shutdown", async () => {
    const create = vi.spyOn(portals, "createGatewayPortalService");
    try {
      const runtime = await createGatewayRuntimeStateForTest();
      runtimes.push(runtime);
      await runtime.startListening();
      runtime.startPermanentPortals(vi.fn());
      const service = runtime.portalService;
      expect(service.list()).toEqual([]);
      expect(service.listClosedPermanent()).toEqual([]);
      expect(service.listWorkerPortals("worker", 1)).toEqual([]);
      const assertCurrent = vi.fn();
      await service.close("unknown", assertCurrent);
      expect(assertCurrent).toHaveBeenCalledOnce();
      expect(create).not.toHaveBeenCalled();
      const closing = createDeferred();
      const release = createDeferred();
      const order: string[] = [];
      const opened = await service.open({
        targetPort: 3000,
        onClose: async () => {
          closing.resolve();
          await release.promise;
          order.push("original");
        },
      });
      expect(service.list()).toMatchObject([{ id: opened.id }]);
      expect(create).toHaveBeenCalledOnce();
      const shutdown = service.closeAll();
      await closing.promise;
      const lateOpen = expect(
        service.open({
          targetPort: 3000,
          onClose: () => {
            order.push("late");
          },
        }),
      ).rejects.toThrow("portals unavailable");
      release.resolve();
      await Promise.all([shutdown, lateOpen]);
      expect(order).toEqual(["original", "late"]);
      expect(service.list()).toEqual([]);
      expect(create).toHaveBeenCalledOnce();
    } finally {
      create.mockRestore();
    }
  });

  it.each([false, true])(
    "isolates portal ingress and leaves it unclaimed for canaries (canary: %s)",
    async (updateCanary) => {
      const runtime = await createGatewayRuntimeStateForTest(undefined, {
        updateCanary,
        cfg: {
          gateway: {
            publicOrigin: "https://control.example.net",
            portals: { ingress: { domain: "previews.example.net", port: 0 } },
          },
        },
        getReadiness: createPreparedReadinessFixture(() => ({
          ready: true,
          coreReady: true,
          failing: [],
          uptimeMs: 1,
        })),
      });
      runtimes.push(runtime);
      const gatewayServers = [...runtime.httpServers];
      await runtime.startListening();
      if (updateCanary) {
        expect(runtime.httpServers).toEqual(gatewayServers);
        return;
      }
      expect(runtime.httpServers).toHaveLength(gatewayServers.length + 1);
      const listener = runtime.httpServers.find((server) => !gatewayServers.includes(server));
      const address = listener?.address();
      expect(address).toMatchObject({ address: "127.0.0.1" });
      if (!address || typeof address === "string") {
        throw new Error("Expected dedicated portal listener");
      }
      expect(await status(address.port, "unknown.previews.example.net", "/ready")).toBe(404);
      const portal = await runtime.portalService.open({ targetPort: 3000 });
      expect(portal.listenPort).toBe(address.port);
      expect(await status(address.port, new URL(portal.url).hostname, "/ready")).toBe(401);
      expect(runtime.httpServers).toHaveLength(gatewayServers.length + 1);
      await runtime.portalService.closeAll();
      expect(listener?.listening).toBe(false);
      expect(runtime.httpServer.listening).toBe(true);
    },
  );

  it("opens permanent portals after the listener starts", async () => {
    const runtime = await createGatewayRuntimeStateForTest(undefined, {
      cfg: { gateway: { portals: { permanent: { notes: { port: 3000, title: "Notes" } } } } },
    });
    runtimes.push(runtime);
    await runtime.startListening();
    const onChanged = vi.fn();
    runtime.startPermanentPortals(onChanged);
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(runtime.portalService.list()).toEqual([
      expect.objectContaining({ id: "p3000", title: "Notes", permanent: { name: "notes" } }),
    ]);
  });

  it("fails startup instead of reusing an occupied external ingress listener", async () => {
    await withServer(
      (_req, res) => res.end("unrelated listener"),
      async (url) => {
        const runtime = await createGatewayRuntimeStateForTest(undefined, {
          cfg: {
            gateway: {
              portals: {
                ingress: { domain: "previews.example.net", port: Number(new URL(url).port) },
              },
            },
          },
        });
        runtimes.push(runtime);
        await expect(runtime.startListening()).rejects.toThrow("portal ingress");
        expect(runtime.portalService.list()).toEqual([]);
        expect(await (await fetch(url)).text()).toBe("unrelated listener");
      },
    );
  });
});
