import { resetPluginRuntimeStateForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { registerPluginHttpRoute } from "openclaw/plugin-sdk/webhook-ingress";
import { afterEach, describe, expect, it, vi } from "vitest";
import { a2aChannelPlugin } from "./channel.js";
import { createA2aGatewayFixture } from "./gateway.test-support.js";
import {
  a2aPeerScope,
  clearA2aTaskReadReceipts,
  currentReceiptGeneration,
  getTaskReceipt,
  recordAcceptedSend,
} from "./task-receipts.js";
import * as taskStores from "./task-store.js";
import { createTerminalStoreFixture } from "./task-store.test-support.js";

afterEach(() => {
  clearA2aTaskReadReceipts();
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

describe("A2A gateway account lifecycle", () => {
  it("registers exact plugin-owned routes and removes them when the account stops", async () => {
    const fixture = createA2aGatewayFixture();
    const lifecycle = a2aChannelPlugin.gateway!.startAccount!(fixture.ctx);

    await vi.waitFor(() => expect(fixture.ctx.getStatus().lifecycle).toBe("ready"));
    expect(fixture.registry.httpRoutes).toEqual(
      ["/.well-known/agent-card.json", "/.well-known/agent.json", "/a2a/v1"].map((path) =>
        expect.objectContaining({ path, auth: "plugin", match: "exact", pluginId: "a2a" }),
      ),
    );
    expect(fixture.ctx.getStatus()).toEqual(
      expect.objectContaining({ lifecycle: "ready", connected: true }),
    );

    fixture.controller.abort();
    await lifecycle;

    expect(fixture.registry.httpRoutes).toEqual([]);
    expect(fixture.ctx.getStatus()).toEqual(
      expect.objectContaining({ lifecycle: "stopped", running: false, connected: false }),
    );
  });

  it("revokes receipts before an awaited store stop that later fails", async () => {
    const fixture = createA2aGatewayFixture();
    let release!: () => void;
    let stopping!: () => void;
    const beganStopping = new Promise<void>((resolve) => {
      stopping = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(taskStores.A2aTaskStore.prototype, "stop").mockImplementation(async () => {
      stopping();
      await gate;
      throw new Error("synthetic store stop failure");
    });
    const lifecycle = a2aChannelPlugin.gateway!.startAccount!(fixture.ctx);
    await vi.waitFor(() => expect(fixture.ctx.getStatus().lifecycle).toBe("ready"));
    const scope = a2aPeerScope({
      accountId: "default",
      peerName: "hermes",
      url: "https://peer.example/a2a",
      outboundToken: undefined,
    });
    expect(
      recordAcceptedSend({
        peerScope: scope,
        taskId: "task-1",
        source: "fixture-source",
        contextId: "fixture-context",
        protocolVersion: "1.0",
        generation: currentReceiptGeneration(),
      }),
    ).toBe(true);
    fixture.controller.abort();
    await beganStopping;
    try {
      expect(getTaskReceipt(scope, "task-1")).toBeUndefined();
    } finally {
      release();
      await expect(lifecycle).rejects.toThrow("synthetic store stop failure");
    }
  });

  it("restores terminal state before admitting any HTTP routes", async () => {
    const fixture = createA2aGatewayFixture();
    const durable = createTerminalStoreFixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(taskStores.openTerminalStore).mockReturnValue({
      ...durable,
      entries: async () => {
        await gate;
        return durable.entries();
      },
    });
    const lifecycle = a2aChannelPlugin.gateway!.startAccount!(fixture.ctx);
    expect(fixture.registry.httpRoutes).toEqual([]);
    release();
    await vi.waitFor(() => expect(fixture.ctx.getStatus().lifecycle).toBe("ready"));
    fixture.controller.abort();
    await lifecycle;
  });

  it("rolls back already registered routes when a later route belongs to another plugin", async () => {
    const fixture = createA2aGatewayFixture();
    const releaseConflict = registerPluginHttpRoute({
      path: "/.well-known/agent.json",
      auth: "plugin",
      match: "exact",
      pluginId: "other-plugin",
      handler: () => true,
      throwOnFailure: true,
    });

    await expect(a2aChannelPlugin.gateway!.startAccount!(fixture.ctx)).rejects.toThrow(
      /other-plugin/,
    );

    expect(fixture.registry.httpRoutes).toEqual([
      expect.objectContaining({
        path: "/.well-known/agent.json",
        pluginId: "other-plugin",
      }),
    ]);
    expect(fixture.ctx.getStatus()).toEqual(
      expect.objectContaining({ lifecycle: "stopped", running: false }),
    );
    releaseConflict();
  });

  it("fails closed without configured peers instead of exposing discovery routes", async () => {
    const fixture = createA2aGatewayFixture();
    fixture.account.configured = false;

    await expect(a2aChannelPlugin.gateway!.startAccount!(fixture.ctx)).rejects.toThrow(
      /not configured/,
    );

    expect(fixture.registry.httpRoutes).toEqual([]);
  });
});
