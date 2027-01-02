import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
  type AgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import {
  callGatewayToolMock,
  createVisionComputerTool,
  gatewayComputerStatusMock,
  listNodesMock,
  loadPairedComputerUseAvailabilityForSurface,
  macComputerNode,
  readActionEnum,
  readFrameId,
  resetComputerToolMocks,
  screenshotPayload,
  v2Descriptor,
} from "./computer-tool.test-helpers.js";
import { wrapToolWithGatewayCallerIdentity } from "./gateway-caller-context.js";

beforeEach(resetComputerToolMocks);
const authorities: AgentRunDelegatedAuthority[] = [];
afterEach(() => {
  for (const authority of authorities.splice(0)) {
    releaseAgentRunDelegatedAuthority(authority);
  }
});

function createHostedComputerTool(options: Parameters<typeof createVisionComputerTool>[0] = {}) {
  const gatewayContext = {} as GatewayRequestContext;
  const operationalRunInstance = createOperationalRunInstanceRef("computer-test");
  const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  authorities.push(authority);
  return wrapToolWithGatewayCallerIdentity(createVisionComputerTool(options), {
    agentId: "main",
    sessionKey: "agent:main:computer-test",
    operationalRunInstance,
    approvalAuthority: authority,
    gatewayContextResolver: () => gatewayContext,
    receiptAuthority: () => {
      if (!validateAgentRunDelegatedAuthority(authority)) {
        throw new Error("agent tool caller authority is no longer active");
      }
    },
  });
}

describe("computer Gateway and node targets", () => {
  it("admits a successor after fencing the old computer tool while its exact close is pending", async () => {
    const target = { sessionKey: "agent:main:computer-cleanup", sessionId: "computer-cleanup" };
    const closeStarted = createDeferredCore<unknown>();
    const releaseClose = createDeferredCore();
    const closeFinished = vi.fn();
    let cleanup: ((reason: string) => Promise<void>) | undefined;
    const tool = createHostedComputerTool({
      boundComputerClose: true,
      registerRunCleanup: (release) => {
        cleanup = release;
      },
    });
    callGatewayToolMock.mockImplementation(async (_method, _options, request) => {
      if (request.params?.action === "__close_execution") {
        closeStarted.resolve(request.params.executionId);
        await releaseClose.promise;
        closeFinished();
        return { payload: { ok: true } };
      }
      return screenshotPayload();
    });
    vi.useFakeTimers();
    const first = withSessionTurn(target, async () => {
      await tool.execute("observe", { action: "screenshot", target: "node" });
      await cleanup!("completion");
    });
    let next: Promise<void> | undefined;
    try {
      const executionId = await closeStarted.promise;
      const admitted = vi.fn();
      next = withSessionTurn(target, async () => {
        admitted();
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(admitted).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(admitted).toHaveBeenCalledOnce();
      expect(closeFinished).not.toHaveBeenCalled();
      await expect(tool.execute("late", { action: "screenshot", target: "node" })).rejects.toThrow(
        "execution is closed",
      );
      expect(
        callGatewayToolMock.mock.calls.filter(
          (call) => call[2].params?.executionId === executionId,
        ),
      ).toHaveLength(2);
    } finally {
      releaseClose.resolve();
      vi.useRealTimers();
      await Promise.all([first, next]);
    }
    expect(closeFinished).toHaveBeenCalledOnce();
  });

  it("advertises a cold Gateway without probing and binds input to the probed generation", async () => {
    const computer = await vi.importActual<typeof import("./computer-tool-gateway.js")>(
      "./computer-tool-gateway.js",
    );
    gatewayComputerStatusMock.mockImplementation(computer.loadGatewayComputerStatus);
    const declared = v2Descriptor(["screenshot", "list_windows"]);
    const ready = {
      ...declared,
      provider: { ...declared.provider, generation: "live-generation" },
    };
    const invokeMock = callGatewayToolMock.getMockImplementation()!;
    callGatewayToolMock.mockImplementation(async (method, options, request, ...rest) => {
      if (method === "computer.status") {
        return {
          configured: true,
          available: request.probe,
          computerUse: request.probe ? ready : declared,
        };
      }
      return invokeMock(method, options, request, ...rest);
    });
    listNodesMock.mockResolvedValue([]);
    const availability = await loadPairedComputerUseAvailabilityForSurface({
      computerAllowed: true,
    });
    const tool = createHostedComputerTool({ pairedNodeComputerUse: availability?.prepared });
    expect(readActionEnum(tool)).toContain("list_windows");
    expect(callGatewayToolMock.mock.calls.map(([method, , request]) => [method, request])).toEqual([
      ["computer.status", { probe: false }],
    ]);
    await tool.execute("observe", { action: "screenshot" });
    expect(callGatewayToolMock.mock.calls[1]?.slice(0, 3)).toEqual([
      "computer.status",
      {},
      { probe: true },
    ]);
    expect(callGatewayToolMock.mock.calls[2]?.[2].generation).toBe("live-generation");
  });

  it("selects a paired node on a published remote Gateway without computer RPCs", async () => {
    const [nodes, computer] = await Promise.all([
      vi.importActual<typeof import("./nodes-utils.js")>("./nodes-utils.js"),
      vi.importActual<typeof import("./computer-tool-gateway.js")>("./computer-tool-gateway.js"),
    ]);
    listNodesMock.mockImplementation(nodes.listNodes);
    gatewayComputerStatusMock.mockImplementation(computer.loadGatewayComputerStatus);
    callGatewayToolMock.mockImplementation(async (method, _options, request) => {
      if (method === "node.list") {
        return { nodes: [macComputerNode()] };
      }
      if (method === "node.invoke") {
        return request.command === "screen.snapshot"
          ? screenshotPayload()
          : { payload: { ok: true } };
      }
      throw new Error(`unknown method: ${method}`);
    });
    const tool = createVisionComputerTool();
    const screenshot = await tool.execute("observe", { action: "screenshot" });
    expect(screenshot.details).toMatchObject({ node: "mac-1" });
    await tool.execute("input", { action: "type", text: "fixture" });
    expect(callGatewayToolMock.mock.calls.map(([method]) => method)).toEqual([
      "node.list",
      "node.invoke",
      "node.invoke",
      "node.invoke",
    ]);
    expect(gatewayComputerStatusMock).not.toHaveBeenCalled();
  });

  it.each([undefined, "gateway"] as const)(
    "refreshes failed prepared discovery for target %s",
    async (target) => {
      const unavailable = {
        configured: true as const,
        available: false as const,
        error: "Desktop temporarily unavailable",
      };
      gatewayComputerStatusMock
        .mockResolvedValueOnce(unavailable)
        .mockResolvedValueOnce(unavailable)
        .mockResolvedValue({
          configured: true,
          available: true,
          computerUse: v2Descriptor(["screenshot"]),
        });
      listNodesMock.mockResolvedValue([]);
      const availability = await loadPairedComputerUseAvailabilityForSurface({
        computerAllowed: true,
      });
      const tool = createHostedComputerTool({ pairedNodeComputerUse: availability?.prepared });
      await expect(tool.execute("unavailable", { action: "screenshot", target })).rejects.toThrow(
        "Desktop temporarily unavailable",
      );
      expect(callGatewayToolMock).not.toHaveBeenCalled();
      const screenshot = await tool.execute("recovered", { action: "screenshot", target });
      expect(screenshot.details).toMatchObject({ target: "gateway" });
      expect(gatewayComputerStatusMock).toHaveBeenCalledTimes(3);
      expect(listNodesMock).toHaveBeenCalledOnce();
      expect(callGatewayToolMock.mock.calls.every(([method]) => method === "computer.invoke")).toBe(
        true,
      );
    },
  );

  it("rejects ephemeral Gateway connections", async () => {
    gatewayComputerStatusMock.mockResolvedValue({
      configured: true,
      available: true,
      computerUse: v2Descriptor(["screenshot"]),
    });
    await expect(
      createVisionComputerTool().execute("observe", { action: "screenshot", target: "gateway" }),
    ).rejects.toThrow("one persistent operator RPC connection");
    expect(callGatewayToolMock).not.toHaveBeenCalled();
    expect(listNodesMock).not.toHaveBeenCalled();
  });

  it("keeps hosted Gateway desktop control when arguments name another Gateway", async () => {
    gatewayComputerStatusMock.mockResolvedValue({
      configured: true,
      available: true,
      computerUse: v2Descriptor(["screenshot"]),
    });
    const screenshot = await createHostedComputerTool().execute("observe", {
      action: "screenshot",
      gatewayUrl: "ws://localhost:18789",
      gatewayToken: "model-supplied-token",
    });
    expect(screenshot.details).toMatchObject({ target: "gateway" });
    expect(listNodesMock).not.toHaveBeenCalled();
  });
  it("publishes Gateway capabilities and controls its desktop without a paired node", async () => {
    const computerUse = v2Descriptor(["screenshot", "left_click", "list_windows"]);
    gatewayComputerStatusMock.mockResolvedValue({ configured: true, available: true, computerUse });
    listNodesMock.mockResolvedValue([]);
    const availability = await loadPairedComputerUseAvailabilityForSurface({
      computerAllowed: true,
      modelHasVision: true,
    });
    let cleanup: ((reason: string) => Promise<void>) | undefined;
    const tool = createHostedComputerTool({
      pairedNodeComputerUse: availability?.prepared,
      registerRunCleanup: (registered) => {
        cleanup = registered;
      },
    });
    expect(readActionEnum(tool)).toContain("list_windows");
    expect(tool.description).toContain("Gateway desktop");
    const screenshot = await tool.execute("observe", { action: "screenshot" });
    expect(screenshot.details).toMatchObject({ target: "gateway" });
    expect(screenshot.details).not.toHaveProperty("node");
    await tool.execute("click", {
      action: "left_click",
      coordinate: [0, 0],
      frameId: readFrameId(screenshot),
    });
    await cleanup?.("completed");
    expect(gatewayComputerStatusMock).toHaveBeenCalledOnce();
    expect(listNodesMock).toHaveBeenCalledOnce();
    expect(callGatewayToolMock.mock.calls.map(([method]) => method)).toEqual([
      "computer.invoke",
      "computer.invoke",
      "computer.invoke",
      "computer.invoke",
    ]);
    expect(
      callGatewayToolMock.mock.calls.every(
        (call) => call[2].generation === computerUse.provider.generation,
      ),
    ).toBe(true);
    expect(callGatewayToolMock.mock.calls.at(-1)?.[2]).toMatchObject({
      command: "computer.act",
      params: { action: "__close_execution" },
    });
  });

  it("unites both hosts' initial actions and keeps explicit node selection on the node", async () => {
    const gateway = v2Descriptor(["screenshot", "list_windows"]);
    const node = v2Descriptor(["screenshot", "get_cursor_position"]);
    gatewayComputerStatusMock.mockResolvedValue({
      configured: true,
      available: true,
      computerUse: gateway,
    });
    listNodesMock.mockResolvedValue([macComputerNode({ nodeId: "gateway", computerUse: node })]);
    const availability = await loadPairedComputerUseAvailabilityForSurface({
      computerAllowed: true,
    });
    const tool = createHostedComputerTool({ pairedNodeComputerUse: availability?.prepared });
    expect(readActionEnum(tool)).toEqual(
      expect.arrayContaining(["list_windows", "get_cursor_position"]),
    );
    const first = await tool.execute("node", { action: "screenshot", node: "gateway" });
    expect(first.details).toMatchObject({ node: "gateway" });
    const second = await tool.execute("sticky", { action: "screenshot" });
    expect(second.details).toMatchObject({ node: "gateway" });
    expect(callGatewayToolMock.mock.calls.every(([method]) => method === "node.invoke")).toBe(true);
    await expect(
      tool.execute("conflict", { action: "screenshot", target: "gateway", node: "gateway" }),
    ).rejects.toThrow("does not accept a node selector");
  });

  it("rejects a node frame on the Gateway even when the node is named gateway", async () => {
    gatewayComputerStatusMock.mockResolvedValue({
      configured: true,
      available: true,
      computerUse: v2Descriptor(["screenshot", "left_click"]),
    });
    listNodesMock.mockResolvedValue([macComputerNode({ nodeId: "gateway" })]);
    const tool = createHostedComputerTool();
    const nodeScreenshot = await tool.execute("node", { action: "screenshot", node: "gateway" });
    await expect(
      tool.execute("wrong-frame", {
        action: "left_click",
        target: "gateway",
        coordinate: [0, 0],
        frameId: readFrameId(nodeScreenshot),
      }),
    ).rejects.toThrow("no screenshot of this computer");
    expect(callGatewayToolMock).toHaveBeenCalledOnce();
    const gatewayScreenshot = await tool.execute("gateway", {
      action: "screenshot",
      target: "gateway",
    });
    await expect(
      tool.execute("wrong-node-frame", {
        action: "left_click",
        node: "gateway",
        coordinate: [0, 0],
        frameId: readFrameId(gatewayScreenshot),
      }),
    ).rejects.toThrow("no screenshot of this computer");
    expect(callGatewayToolMock).toHaveBeenCalledTimes(2);
  });

  it("reopens an idle-retired Gateway before takeover and freshly observes the same target", async () => {
    const first = v2Descriptor(["screenshot", "left_click"]);
    const second = v2Descriptor(["screenshot", "left_click"], {
      provider: { ...first.provider, generation: "generation-2" },
    });
    gatewayComputerStatusMock
      .mockResolvedValueOnce({ configured: true, available: true, computerUse: first })
      .mockResolvedValue({ configured: true, available: true, computerUse: second });
    let retired = false;
    callGatewayToolMock.mockImplementation(async (_method, _options, request) => {
      if (request.generation === first.provider.generation && retired) {
        throw new Error(
          "Error: COMPUTER_STALE_OBSERVATION: refresh the Gateway computer before acting",
        );
      }
      return request.command === "screen.snapshot"
        ? screenshotPayload()
        : { payload: { ok: true } };
    });
    const tool = createHostedComputerTool({ idempotencyScope: "manual-handoff" });
    const before = await tool.execute("before", { action: "screenshot", target: "gateway" });
    retired = true;
    const after = await tool.execute("resume", { action: "take_control" });
    expect(after.details).toMatchObject({ action: "take_control", target: "gateway" });
    expect(after.content.some((part) => part.type === "image")).toBe(true);
    expect(readFrameId(after)).not.toBe(readFrameId(before));
    expect(gatewayComputerStatusMock).toHaveBeenCalledTimes(2);
    const requests = callGatewayToolMock.mock.calls.map(([method, , request]) => ({
      method,
      ...request,
    }));
    expect(
      requests.map(({ method, command, generation }) => [method, command, generation]),
    ).toEqual([
      ["computer.invoke", "screen.snapshot", first.provider.generation],
      ["computer.invoke", "computer.act", first.provider.generation],
      ["computer.invoke", "computer.act", second.provider.generation],
      ["computer.invoke", "screen.snapshot", second.provider.generation],
    ]);
    expect(requests[1]?.params).toEqual(requests[2]?.params);
    expect(requests[1]?.params.action).toBe("__take_control");
    expect(requests[1]?.idempotencyKey).toBe(requests[2]?.idempotencyKey);
    expect(listNodesMock).not.toHaveBeenCalled();
  });

  it.each([
    "Gateway request timed out after takeover",
    "COMPUTER_STALE_OBSERVATION: operator took control again",
  ])("does not replay an uncertain or already-applied Gateway takeover: %s", async (message) => {
    gatewayComputerStatusMock.mockResolvedValue({
      configured: true,
      available: true,
      computerUse: v2Descriptor(["screenshot"]),
    });
    callGatewayToolMock.mockRejectedValue(new Error(message));
    const tool = createHostedComputerTool();
    await expect(
      tool.execute("resume", { action: "take_control", target: "gateway" }),
    ).rejects.toThrow(message);
    expect(callGatewayToolMock).toHaveBeenCalledOnce();
    expect(gatewayComputerStatusMock).toHaveBeenCalledOnce();
    expect(listNodesMock).not.toHaveBeenCalled();
  });

  it("reopens a retired Gateway for plain input without replaying it, and refuses stale frames", async () => {
    const first = v2Descriptor(["screenshot", "left_click", "type"]);
    const second = v2Descriptor(["screenshot", "left_click", "type"], {
      provider: { ...first.provider, generation: "generation-2" },
    });
    gatewayComputerStatusMock
      .mockResolvedValueOnce({ configured: true, available: true, computerUse: first })
      .mockResolvedValue({ configured: true, available: true, computerUse: second });
    const availability = await loadPairedComputerUseAvailabilityForSurface({
      computerAllowed: true,
    });
    let cleanup: ((reason: string) => Promise<void>) | undefined;
    const tool = createHostedComputerTool({
      pairedNodeComputerUse: availability?.prepared,
      contextEpoch: { value: 0 },
      registerRunCleanup: (registered) => {
        cleanup = registered;
      },
    });
    let retired = false;
    callGatewayToolMock.mockImplementation(async (_method, _options, request) => {
      if (request.params.action === "__close_execution") {
        return { payload: { ok: true } };
      }
      if (request.generation === first.provider.generation && retired) {
        throw new Error("Error: COMPUTER_STALE_OBSERVATION: Gateway computer generation changed");
      }
      return request.command === "screen.snapshot"
        ? screenshotPayload()
        : { payload: { ok: true } };
    });
    const before = await tool.execute("before", { action: "screenshot" });
    retired = true;
    // Plain unbound input reopens the retired Gateway binding and dispatches
    // exactly once on the new generation, like a fresh tool would; it is never
    // replayed afterwards.
    const typed = await tool.execute("input", { action: "type", text: "fixture" });
    expect(typed.details).toMatchObject({ action: "type", target: "gateway" });
    expect(gatewayComputerStatusMock).toHaveBeenCalledTimes(2);
    expect(
      callGatewayToolMock.mock.calls.filter((call) => call[2].params.action === "type"),
    ).toHaveLength(1);
    // The reopened generation delivers a fresh post-act frame with imagery.
    expect(typed.content.some((part) => part.type === "image")).toBe(true);
    const typedFrameId = readFrameId(typed);
    expect(typedFrameId).not.toBe(readFrameId(before));
    const after = await tool.execute("recover", { action: "screenshot" });
    // The screenshot reuses the binding the plain-input probe already
    // refreshed, so it adds no further status call.
    expect(gatewayComputerStatusMock).toHaveBeenCalledTimes(2);
    // The screen is unchanged since the type's own post-act screenshot, so the
    // recover screenshot hands back that already-delivered frame instead of a
    // duplicate image.
    expect(readFrameId(after)).toBe(typedFrameId);
    await expect(
      tool.execute("old-frame", {
        action: "left_click",
        coordinate: [0, 0],
        frameId: readFrameId(before),
      }),
    ).rejects.toThrow("frameId does not match");
    await tool.execute("fresh-input", {
      action: "left_click",
      coordinate: [0, 0],
      frameId: readFrameId(after),
    });
    await cleanup?.("completed");
    expect(
      callGatewayToolMock.mock.calls.filter((call) => call[2].params.action === "left_click"),
    ).toHaveLength(1);
    expect(
      callGatewayToolMock.mock.calls
        .filter((call) => call[2].params.action === "__close_execution")
        .map((call) => call[2].generation)
        .toSorted((a, b) => a.localeCompare(b)),
    ).toEqual([first.provider.generation, second.provider.generation]);
    expect(listNodesMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["gateway", "screenshot"],
    ["node", "screenshot"],
    ["gateway", "take_control"],
    ["node", "take_control"],
    ["gateway", "list_windows"],
    ["node", "list_windows"],
  ] as const)("bounds stale recovery on %s for %s", async (target, action) => {
    const computerUse = v2Descriptor(["screenshot", "list_windows"]);
    gatewayComputerStatusMock.mockResolvedValue({ configured: true, available: true, computerUse });
    listNodesMock.mockResolvedValue([macComputerNode({ computerUse })]);
    callGatewayToolMock.mockRejectedValue(
      new Error(
        action === "screenshot"
          ? "COMPUTER_STALE_OBSERVATION: native capture retired"
          : "COMPUTER_STALE_OBSERVATION: refresh the Gateway computer before acting",
      ),
    );
    const tool = createHostedComputerTool();
    await expect(tool.execute("observe", { action, target })).rejects.toThrow(
      "COMPUTER_STALE_OBSERVATION",
    );
    expect(callGatewayToolMock).toHaveBeenCalledTimes(target === "gateway" ? 2 : 1);
    // list_windows is a plain unbound act observation, so its pre-dispatch
    // Gateway binding probe adds exactly one status call; snapshot-path
    // actions (screenshot, take_control) are not probed.
    expect(gatewayComputerStatusMock).toHaveBeenCalledTimes(
      target === "gateway" ? (action === "list_windows" ? 3 : 2) : 0,
    );
    expect(listNodesMock).toHaveBeenCalledTimes(target === "gateway" ? 0 : 1);
  });

  it("accepts input bound to an observation that reopened the Gateway", async () => {
    const first = v2Descriptor(["get_accessibility_tree", "left_click"]);
    const second = { ...first, provider: { ...first.provider, generation: "generation-2" } };
    gatewayComputerStatusMock
      .mockResolvedValueOnce({ configured: true, available: true, computerUse: first })
      .mockResolvedValue({ configured: true, available: true, computerUse: second });
    callGatewayToolMock.mockImplementation(async (_method, _options, request) => {
      if (request.generation === first.provider.generation) {
        throw new Error("COMPUTER_STALE_OBSERVATION: Gateway computer generation changed");
      }
      return request.params.action === "get_accessibility_tree"
        ? { payload: { ok: true, observation: { kind: "screen", observationId: "reopened" } } }
        : screenshotPayload();
    });
    const tool = createHostedComputerTool();
    await tool.execute("observe", { action: "get_accessibility_tree", target: "gateway" });
    callGatewayToolMock.mockResolvedValueOnce({ payload: { ok: true } });
    await tool.execute("input", {
      action: "left_click",
      elementRef: "button",
      observationId: "reopened",
    });
    expect(
      callGatewayToolMock.mock.calls
        .map((call) => call[2])
        .find((request) => request.params.action === "left_click"),
    ).toMatchObject({
      generation: second.provider.generation,
      params: { elementRef: "button", observationId: "reopened" },
    });
  });

  it("explains the paired-node retry for an explicit Gateway target when no Gateway provider is configured", async () => {
    gatewayComputerStatusMock.mockResolvedValue({ configured: false, available: false });
    listNodesMock.mockResolvedValue([macComputerNode()]);
    const tool = createHostedComputerTool();

    await expect(
      tool.execute("unconfigured-gateway", { action: "screenshot", target: "gateway" }),
    ).rejects.toThrow(/Gateway computer is not configured.*Omit target, or use target: node/);
    expect(callGatewayToolMock).not.toHaveBeenCalled();
  });

  it("surfaces Gateway cleanup failure without dropping execution cleanup", async () => {
    gatewayComputerStatusMock.mockResolvedValue({
      configured: true,
      available: true,
      computerUse: v2Descriptor(["screenshot"]),
    });
    let cleanup: ((reason: string) => Promise<void>) | undefined;
    const tool = createHostedComputerTool({
      registerRunCleanup: (registered) => {
        cleanup = registered;
      },
    });
    callGatewayToolMock.mockResolvedValueOnce(screenshotPayload());
    await tool.execute("observe", { action: "screenshot" });
    callGatewayToolMock.mockRejectedValue(new Error("cleanup failed"));
    await expect(cleanup?.("completed")).rejects.toThrow("desktop cleanup failed");
  });
});
