import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { AgentIdentityResult } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { createApplicationGateway } from "../../test-helpers/application-context-fixtures.ts";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { holdReconnectReply } from "../../test-helpers/reconnect-reply.ts";
import { createAgentIdentityCapability, fetchAgentIdentity } from "./identity.ts";

function identityFixture(request: GatewayRequestHandler) {
  const client = createTestGatewayClient(request);
  const { gateway, publish, publishEvent } = createApplicationGateway();
  function update(patch: Partial<ApplicationGatewaySnapshot>) {
    publish({ ...gateway.snapshot, ...patch });
  }
  update({ client, phase: "connected" });
  return { client, update, publishEvent, capability: createAgentIdentityCapability(gateway) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("revalidates only live identities after a reconnect reply without holding explicit demand", async () => {
  const request = vi.fn(async (_method: string, params: unknown) => params);
  const { capability, client, update } = identityFixture(request);
  await capability.ensure(["main", "removed", "selected"]);
  request.mockClear();
  update({ phase: "reconnecting" });
  const release = holdReconnectReply(client);
  update({ phase: "connected" });
  capability.invalidate(["removed"]);
  await capability.ensure(["selected"]);
  expect(request.mock.calls).toEqual([["agent.identity.get", { agentId: "selected" }]]);
  release();
  await Promise.resolve();
  expect(request.mock.calls.slice(1)).toEqual([["agent.identity.get", { agentId: "main" }]]);
});

it.each(["account", "recovery scope", "read access"])(
  "retires identities when the same client's %s changes",
  async (change) => {
    const pending = createDeferred<AgentIdentityResult>();
    const original = { agentId: "main", name: "Main", avatar: "" };
    const request = vi.fn().mockResolvedValueOnce(original).mockReturnValue(pending.promise);
    const source = createApplicationGateway();
    const hello = gatewayHelloForMethods(["agent.identity.get"], ["operator.read"]);
    hello.auth!.recoveryScope = "test-recovery-scope";
    source.publish({
      ...source.gateway.snapshot,
      client: createTestGatewayClient(request),
      phase: "connected",
      hello,
      selfUser: { id: "alice", name: "Alice" },
    });
    const capability = createAgentIdentityCapability(source.gateway);
    await capability.ensure(["main"]);
    source.publish({
      ...source.gateway.snapshot,
      phase: "reconnecting",
      hello: null,
      selfUser: undefined,
    });
    expect(capability.get("main")).toEqual(original);
    source.publish({ ...source.gateway.snapshot, phase: "connected", hello });
    const old = capability.ensure(["main"]);
    source.publish({
      ...source.gateway.snapshot,
      ...(change === "account"
        ? { selfUser: { id: "bob", name: "Bob" } }
        : {
            selfUser: undefined,
            hello: {
              ...hello,
              auth: {
                ...hello.auth!,
                ...(change === "recovery scope" ? { recoveryScope: "bob-scope" } : { scopes: [] }),
              },
            },
          }),
    });
    expect(capability.get("main")).toBeNull();
    pending.resolve(original);
    await old;
    expect(capability.get("main")).toBeNull();
  },
);

it("retains settled identity during a blip and retires it for a different client", async () => {
  const refreshed = createDeferred<AgentIdentityResult>();
  const original = { agentId: "main", name: "Main", avatar: "" };
  const request = vi.fn().mockResolvedValueOnce(original).mockReturnValue(refreshed.promise);
  const { capability, update } = identityFixture(request);
  await capability.ensure(["main"]);
  update({ phase: "reconnecting" });
  expect(capability.get("main")).toEqual(original);
  update({ phase: "connected" });
  expect(capability.get("main")).toEqual(original);
  const refresh = capability.ensure(["main"]);
  update({ client: createTestGatewayClient(request) });
  expect(capability.get("main")).toBeNull();
  refreshed.resolve({ ...original, name: "Old connection" });
  await refresh;
  expect(capability.get("main")).toBeNull();
});

it.each([undefined, 7_000])(
  "paces rejected identity reads per agent (retry hint %s)",
  async (hint) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    const unavailable = new GatewayProtocolRequestError({
      code: "UNAVAILABLE",
      message: "agent.identity.get unavailable during gateway restart",
      details: { reason: "gateway-restarting" },
      retryable: true,
      retryAfterMs: hint,
    });
    const request = vi.fn().mockRejectedValue(unavailable);
    const { client, capability } = identityFixture(request);
    let now = 0;
    for (const [attempt, backoff] of [500, 1_000, 2_000, 4_000, 5_000, 5_000].entries()) {
      await capability.ensure([" main ", "main"]);
      for (let render = 0; render < 40; render += 1) {
        await capability.ensure(["main"]);
      }
      expect(request).toHaveBeenCalledTimes(attempt + 1);
      now += Math.max(backoff, hint ?? 0);
      clock.mockReturnValue(now - 1);
      await expect(fetchAgentIdentity(client, "main")).rejects.toBe(unavailable);
      expect(request).toHaveBeenCalledTimes(attempt + 1);
      clock.mockReturnValue(now);
    }

    const recovered = { agentId: "main", name: "Recovered", avatar: "" };
    request.mockResolvedValueOnce(recovered);
    await capability.ensure(["main"]);
    expect(capability.get("main")).toBe(recovered);
    await capability.ensure(["other"]);
    expect(request).toHaveBeenCalledTimes(8);

    clock.mockReturnValue(now + 60_000);
    await capability.ensure(["main"]);
    clock.mockReturnValue(now + 60_000 + Math.max(500, hint ?? 0));
    await capability.ensure(["main"]);
    expect(request).toHaveBeenCalledTimes(8);
    expect(capability.get("main")).toBe(recovered);
  },
);

it.each([
  { name: "restart", restartPending: true, suspensionPhase: "accepting" },
  { name: "suspension preparation", restartPending: false, suspensionPhase: "preparing" },
  { name: "suspension drain", restartPending: false, suspensionPhase: "draining" },
  { name: "prepared suspension", restartPending: false, suspensionPhase: "prepared" },
] as const)("retains identity and pauses refresh during $name", async (unavailable) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(0);
  const original = { agentId: "main", name: "Main", avatar: "/avatar/main?v=old" };
  const replacement = { ...original, avatar: "/avatar/main?v=new" };
  const request = vi.fn().mockResolvedValueOnce(original).mockResolvedValue(replacement);
  const { capability, update } = identityFixture(request);
  await capability.ensure(["main"]);
  clock.mockReturnValue(60_000);
  update({
    restartPending: unavailable.restartPending,
    suspensionPhase: unavailable.suspensionPhase,
  });
  for (let render = 0; render < 40; render += 1) {
    await capability.ensure(["main"]);
  }
  expect(request).toHaveBeenCalledOnce();
  expect(capability.get("main")).toBe(original);

  update({ restartPending: false, suspensionPhase: "accepting" });
  await capability.ensure(["main"]);
  expect(request).toHaveBeenCalledOnce();
  expect(capability.get("main")).toBe(original);
});

it.each(["reconnect", "config", "agent"])(
  "retires failed identity reads on %s invalidation",
  async (kind) => {
    vi.spyOn(Date, "now").mockReturnValue(0);
    const result = { agentId: "main", name: "Current", avatar: "" };
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("Unavailable"))
      .mockResolvedValue(result);
    const { capability, update, publishEvent } = identityFixture(request);
    await capability.ensure(["main"]);
    if (kind === "reconnect") {
      update({ phase: "reconnecting" });
      update({ phase: "connected" });
    } else if (kind === "config") {
      publishEvent({ type: "event", event: "config.changed" });
    } else {
      capability.invalidate(["main"]);
    }
    await capability.ensure(["main"]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(capability.get("main")).toBe(result);
  },
);

it.each(["local", "Gateway", "reconnect"])(
  "rejects an in-flight identity after %s invalidation",
  async (source) => {
    const staleRequest = createDeferred<AgentIdentityResult>();
    const currentRequest = createDeferred<AgentIdentityResult>();
    const request = vi
      .fn()
      .mockImplementationOnce(() => staleRequest.promise)
      .mockImplementationOnce(() => currentRequest.promise);
    const { capability, update, publishEvent } = identityFixture(request);
    const publish = vi.fn();
    capability.subscribe(publish);

    const stale = capability.ensure(["main"]);
    if (source === "reconnect") {
      update({ phase: "reconnecting" });
      update({ phase: "connected" });
    } else if (source === "Gateway") {
      publishEvent(gatewayEventFrame("agent.identity.changed", { agentId: "main" }));
    } else {
      capability.invalidate(["main"]);
    }
    if (source !== "reconnect") {
      expect(publish).toHaveBeenCalledOnce();
    }
    const current = capability.ensure(["main"]);

    staleRequest.resolve({ agentId: "main", name: "Stale", avatar: "" });
    await stale;
    expect(capability.entries()).toEqual([]);

    currentRequest.resolve({ agentId: "main", name: "Current", avatar: "" });
    await current;
    expect(capability.get("main")?.name).toBe("Current");
  },
);

it("retains a large roster across overlapping and repeated identity updates", async () => {
  const pending = createDeferred();
  const ids = Array.from({ length: 300 }, (_, index) => `agent-${index}`);
  const request = vi.fn((_method: string, params: unknown) => {
    const { agentId } = params as { agentId: string };
    return pending.promise.then(() => ({ agentId, name: agentId, avatar: "" }));
  });
  const { capability } = identityFixture(request);
  const publish = vi.fn();
  capability.subscribe(publish);
  const updates = Array.from({ length: 40 }, () => capability.ensure(ids));
  pending.resolve();
  await Promise.all(updates);
  expect(request).toHaveBeenCalledTimes(ids.length);
  expect(capability.entries()).toHaveLength(ids.length);
  expect(publish).toHaveBeenCalledTimes(1);
  await capability.ensure(ids);
  expect(request).toHaveBeenCalledTimes(ids.length);
  expect(publish).toHaveBeenCalledTimes(1);
});

it("shares identity requests between the sidebar and the selected chat", async () => {
  const { fetchAssistantIdentity } = await import("../../app/assistant-identity.ts");
  const result = { agentId: "main", name: "Main", avatar: "/avatar/main?v=1" };
  const request = vi.fn().mockResolvedValue(result);
  const { client, capability } = identityFixture(request);

  const [, assistant] = await Promise.all([
    capability.ensure(["main"]),
    fetchAssistantIdentity(client, "main"),
  ]);
  expect(capability.get("main")?.avatar).toBe(result.avatar);
  expect(assistant?.avatar).toBe(result.avatar);
  expect(request).toHaveBeenCalledOnce();
});

it.each(["sidebar", "chat"])(
  "shares an invalidated identity when %s refreshes first",
  async (first) => {
    const { fetchAssistantIdentity } = await import("../../app/assistant-identity.ts");
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    const oldIdentity = { agentId: "main", name: "Main", avatar: "/avatar/main?v=old" };
    const replacement = { ...oldIdentity, avatar: "/avatar/main?v=replaced" };
    const refresh = createDeferred<AgentIdentityResult>();
    const request = vi.fn().mockResolvedValueOnce(oldIdentity).mockReturnValueOnce(refresh.promise);
    const { client, capability } = identityFixture(request);
    const publish = vi.fn();
    capability.subscribe(publish);
    await capability.ensure(["main"]);
    clock.mockReturnValue(600_000);
    const idle = Promise.all([capability.ensure(["main"]), fetchAssistantIdentity(client, "main")]);
    expect(request).toHaveBeenCalledOnce();
    await idle;

    capability.invalidate(["main"]);
    const firstRefresh =
      first === "sidebar" ? capability.ensure(["main"]) : fetchAssistantIdentity(client, "main");
    clock.mockReturnValue(1_200_000);
    const waitingChat = fetchAssistantIdentity(client, "main");
    expect(request).toHaveBeenCalledTimes(2);
    expect(capability.get("main")).toBeNull();
    refresh.resolve(replacement);
    await firstRefresh;
    expect((await waitingChat)?.avatar).toBe(replacement.avatar);
    await capability.ensure(["main"]);
    expect(capability.get("main")?.avatar).toBe(replacement.avatar);
    expect(request).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(3);
    clock.mockReturnValue(1_800_000);
    await Promise.all([capability.ensure(["main"]), fetchAssistantIdentity(client, "main")]);
    expect(request).toHaveBeenCalledTimes(2);
  },
);
