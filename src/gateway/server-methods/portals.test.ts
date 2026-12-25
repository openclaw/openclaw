import { describe, expect, it, vi } from "vitest";
import type {
  PortalOpenResult,
  PortalSummary,
} from "../../../packages/gateway-protocol/src/index.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCoreOperatorGatewayMethodScope } from "../methods/core-method-policy.js";
import type { GatewayPortalService } from "../portals/portal-service.js";
import { requestText, usePortalHarness } from "../portals/portal.test-support.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { makeClient } from "../server-broadcast.test-helpers.js";
import { GatewayClientRegistry } from "../server/client-registry.js";
import { portalHandlers } from "./portals.js";
import type { GatewayClient } from "./types.js";

const publicPortal = {
  id: "p3000",
  title: "App",
  port: 3000,
  listenPort: 43123,
  publicUrl: "http://127.0.0.1:43123/",
  createdAtMs: 1,
};
const portal = {
  ...publicPortal,
  tokenQuery: `openclaw_portal=${"a".repeat(64)}`,
  url: `http://127.0.0.1:43123/?openclaw_portal=${"a".repeat(64)}`,
} satisfies PortalOpenResult;

function createService(overrides: Partial<GatewayPortalService>): GatewayPortalService {
  return {
    isPermanentPort: () => false,
    list: () => [],
    listClosedPermanent: () => [],
    listWorkerPortals: () => [],
    open: vi.fn(),
    close: vi.fn(),
    closeWorkerPortals: vi.fn(),
    closeAll: vi.fn(),
    ...overrides,
  };
}

function harness(
  service?: GatewayPortalService,
  scopes = ["operator.admin"],
  config: OpenClawConfig = { tools: { profile: "full" } },
  internal?: GatewayClient["internal"],
) {
  const broadcast = vi.fn();
  const invoke = async (method: keyof typeof portalHandlers, params: Record<string, unknown>) => {
    const respond = vi.fn();
    await portalHandlers[method]!({
      params,
      respond,
      client: { connect: { scopes }, internal } as never,
      context: { portalService: service, broadcast, getRuntimeConfig: () => config } as never,
    } as never);
    return respond;
  };
  const expectSuccess = async (method: string, params: Record<string, unknown>, result: unknown) =>
    expect((await invoke(method, params)).mock.calls[0]).toEqual([true, result, undefined]);
  const expectChanged = (portals: PortalSummary[]) =>
    expect(broadcast).toHaveBeenLastCalledWith("portal.changed", { portals }, { dropIfSlow: true });
  return { invoke, expectSuccess, expectChanged };
}

function expectFailure(response: ReturnType<typeof vi.fn>, error: Record<string, unknown>) {
  expect(response).toHaveBeenCalledWith(false, undefined, expect.objectContaining(error));
}

describe("portal gateway methods", () => {
  const { target, makeService } = usePortalHarness();

  it("admits Gateway-host opens through owner authority and configured portal policy", async () => {
    const { service } = makeService();
    for (const [scopes, tools] of [
      [["operator.write"], { profile: "full" }],
      [["operator.admin"], { profile: "messaging" }],
      [["operator.admin"], { profile: "full", deny: ["portal"] }],
      [["operator.admin"], { profile: "full", deny: ["group:ui"] }],
      [["operator.admin"], { allow: ["exec"] }],
      [["operator.admin"], { gatewayPolicy: { allow: ["portal"], actions: { portal: ["list"] } } }],
    ] satisfies Array<[string[], NonNullable<OpenClawConfig["tools"]>]>) {
      const response = await harness(service, scopes, { tools }).invoke("portal.open", {
        port: target.port,
      });
      expect(response.mock.calls[0]?.[0]).toBe(false);
      expect(response.mock.calls[0]?.[2]?.code).toBe("FORBIDDEN");
      expect(response.mock.calls[0]?.[2]?.message).toContain(
        scopes.includes("operator.admin")
          ? "Ask a Gateway admin to change the Gateway-wide tool policy."
          : "Ask the Gateway owner to do it.",
      );
      expect(service.list()).toEqual([]);
    }
    const owner = harness(service, ["operator.admin"], {
      tools: { profile: "messaging", alsoAllow: ["portal"] },
    });
    const response = await owner.invoke("portal.open", { port: target.port });
    expect(response.mock.calls[0]?.[0]).toBe(true);
    const opened = service.list()[0]!;
    expect(await requestText(opened.publicUrl)).toMatchObject({ status: 401 });
    expect(await requestText(opened.url!)).toMatchObject({ status: 200, body: "target" });
    await harness(service, ["operator.write"], { tools: { deny: ["portal"] } }).expectSuccess(
      "portal.close",
      { id: opened.id },
      { closed: true },
    );
  });

  it("refuses an environment ID without conversation authority and never opens the host", async () => {
    const { service } = makeService();
    const response = await harness(service).invoke("portal.open", {
      port: target.port,
      environmentId: "someone-elses-worker",
    });
    expectFailure(response, {
      code: "FORBIDDEN",
      message: expect.stringContaining("portal.session.open"),
    });
    expect(service.list()).toEqual([]);
  });

  it("uses Gateway-wide policy for sessionless host opens on a multi-agent Gateway", async () => {
    const { service } = makeService();
    const config: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: { alpha: { tools: { deny: ["portal"] } }, beta: {} },
      },
      tools: { profile: "messaging", alsoAllow: ["portal"] },
    };
    const owner = harness(service, ["operator.admin"], config);
    const response = await owner.invoke("portal.open", { port: target.port });
    expect(response.mock.calls[0]?.[0], JSON.stringify(response.mock.calls[0]?.[2])).toBe(true);
    expect(await requestText(service.list()[0]!.url!)).toMatchObject({
      status: 200,
      body: "target",
    });
  });

  it("keeps a retained owner grant within the effective request scopes", async () => {
    const { service } = makeService();
    const narrowed = harness(
      service,
      ["operator.write"],
      { tools: { profile: "full" } },
      {
        operatorRunAuthority: createTestOperatorAuthority({
          profileId: "retained-owner",
          scopes: ["operator.admin"],
        }),
      },
    );
    expectFailure(await narrowed.invoke("portal.open", { port: target.port }), {
      code: "FORBIDDEN",
    });
    expect(service.list()).toEqual([]);
  });

  it("lets writers reopen only configured permanent host ports under restrictive tool policy", async () => {
    const { service } = makeService({ permanent: { app: { port: target.port, title: "App" } } });
    const initial = await service.open({ targetPort: target.port });
    const writer = harness(service, ["operator.write"], {
      tools: { profile: "messaging", deny: ["portal"], gatewayPolicy: { allow: [] } },
    });
    await writer.expectSuccess("portal.close", { id: initial.id }, { closed: true });
    await writer.expectSuccess(
      "portal.list",
      {},
      {
        portals: [],
        closedPermanent: [{ name: "app", title: "App", port: target.port }],
      },
    );
    await writer.expectSuccess(
      "portal.open",
      { port: target.port },
      expect.objectContaining({ port: target.port, permanent: { name: "app" } }),
    );
    const reopened = service.list()[0]!;
    expect(reopened.tokenQuery).not.toBe(initial.tokenQuery);
    expect(await requestText(reopened.publicUrl)).toMatchObject({ status: 401 });
    expect(await requestText(reopened.url!)).toMatchObject({ status: 200, body: "target" });
    const otherPort = target.port === 65535 ? 65534 : target.port + 1;
    for (const params of [
      { port: otherPort },
      { port: target.port, environmentId: "someone-elses-worker" },
    ]) {
      const response = await writer.invoke("portal.open", params);
      expect(response.mock.calls[0]?.[0]).toBe(false);
    }
    expect(service.list()).toEqual([reopened]);
  });

  it.each(["%s", " %s ", "%s\n"])("closes a live portal with id %j", async (pattern) => {
    const { service, httpServers } = makeService();
    const { expectSuccess } = harness(service);
    await expectSuccess(
      "portal.open",
      { port: target.port },
      expect.objectContaining({ port: target.port }),
    );
    const opened = service.list()[0]!;
    expect(await requestText(opened.url!)).toMatchObject({ status: 200, body: "target" });
    const listeners = [...httpServers];
    await expectSuccess("portal.close", { id: pattern.replace("%s", opened.id) }, { closed: true });
    await expectSuccess("portal.list", {}, { portals: [] });
    expect(httpServers).toEqual([]);
    for (const listener of listeners) {
      expect(listener.listening).toBe(false);
      expect(listener.address()).toBeNull();
    }
  });

  it("registers list and mutations with least-privilege scopes", () => {
    expect(resolveCoreOperatorGatewayMethodScope("portal.list")).toBe("operator.read");
    expect(resolveCoreOperatorGatewayMethodScope("portal.open")).toBe("operator.write");
    expect(resolveCoreOperatorGatewayMethodScope("portal.close")).toBe("operator.write");
  });

  it("round-trips list, open, and idempotent close with replace-set broadcasts", async () => {
    let portals: PortalSummary[] = [];
    const service = createService({
      list: () => portals,
      open: vi.fn(async () => {
        portals = [portal];
        return portal;
      }),
      close: vi.fn(async () => {
        portals = [];
      }),
    });
    const { expectSuccess, expectChanged } = harness(service);
    await expectSuccess("portal.list", {}, { portals: [] });
    await expectSuccess("portal.open", { port: 3000, title: "App" }, portal);
    expect(service.open).toHaveBeenCalledWith({ targetPort: 3000, title: "App" });
    expectChanged([publicPortal]);
    await expectSuccess("portal.close", { id: "missing" }, { closed: true });
    expectChanged([]);
  });

  it("returns portal credentials only to write-capable operators", async () => {
    const service = createService({ list: () => [portal] });

    const list = async (scope: string) =>
      (await harness(service, [scope]).invoke("portal.list", {})).mock.calls[0]?.[1];
    expect(await list("operator.read")).toEqual({ portals: [publicPortal] });
    expect(await list("operator.write")).toEqual({ portals: [portal] });
    expect(await list("operator.admin")).toEqual({ portals: [portal] });
  });

  it("lists closed permanent portals so any operator can see what to reopen", async () => {
    const closedPermanent = [{ name: "docs", title: "Docs", port: 3000 }];
    const service = createService({ list: () => [], listClosedPermanent: () => closedPermanent });
    for (const scope of ["operator.read", "operator.write"]) {
      const response = await harness(service, [scope]).invoke("portal.list", {});
      expect(response.mock.calls[0]?.[1]).toEqual({ portals: [], closedPermanent });
    }
  });

  it("rejects malformed requests before service access and reports absent transports", async () => {
    const service = createService({ list: vi.fn(() => []), listWorkerPortals: vi.fn(() => []) });
    const invalid = await harness(service).invoke("portal.open", { port: 0 });
    expectFailure(invalid, { code: "INVALID_REQUEST" });
    expect(service.open).not.toHaveBeenCalled();

    const unavailable = await harness().invoke("portal.list", {});
    expectFailure(unavailable, { code: "INVALID_REQUEST", message: "portals unavailable" });
  });

  it("returns Error messages without the Error prefix", async () => {
    const service = createService({
      open: vi.fn(async () => {
        throw new Error("portal bind failed");
      }),
    });

    const response = await harness(service).invoke("portal.open", { port: 3000 });
    expectFailure(response, { code: "UNAVAILABLE", message: "portal bind failed" });
  });

  it("delivers portal changes only to read-capable operators", () => {
    const peers = [
      makeClient("pairing", "operator", ["operator.pairing"]),
      makeClient("node", "node", ["operator.read"]),
      makeClient("read", "operator", ["operator.read"]),
      makeClient("write", "operator", ["operator.write"]),
    ];
    const clients = new GatewayClientRegistry(peers.map(({ client }) => client));
    createGatewayBroadcaster({ clients }).broadcast("portal.changed", { portals: [portal] });

    expect(
      Object.fromEntries(peers.map(({ client, socket }) => [client.connId, socket.events])),
    ).toEqual({
      pairing: [],
      node: [],
      read: ["portal.changed"],
      write: ["portal.changed"],
    });
  });
});
