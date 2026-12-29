import { Value } from "typebox/value";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDesktopSessionRegistry } from "../../gateway/desktop/session-registry.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { createWorkerComputerService } from "../../gateway/worker-environments/computer-service.js";
import type { PreparedWorkerComputer } from "../../gateway/worker-environments/computer-transport.js";
import {
  COMPUTER_USE,
  createHarness,
} from "../../gateway/worker-environments/computer-transport.test-support.js";
import {
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { parseNodeWorkerComputerInput } from "../../worker/node-computer-protocol.js";
import type { ComputerToolTransport } from "./computer-tool.js";
import {
  callGatewayToolMock,
  createComputerTool,
  gatewayComputerStatusMock,
  listNodesMock,
  macComputerNode,
  screenshotPayload,
  sleepMock,
} from "./computer-tool.test-helpers.js";
import { wrapToolWithGatewayCallerIdentity } from "./gateway-caller-context.js";

function attachedDesktopHarness(desktopRegistry?: ReturnType<typeof createDesktopSessionRegistry>) {
  const h = createHarness();
  h.releaseClaim();
  h.state.environment = { ...h.state.environment, state: "ready", attachedSessionIds: [] };
  const computers = createWorkerComputerService({ ...h.options, desktopRegistry });
  const attachment = {
    environmentId: h.state.environment.environmentId,
    ownerEpoch: h.state.environment.ownerEpoch,
    sessionId: h.claim.sessionId,
    sessionKey: h.state.placement.sessionKey,
    agentId: h.state.placement.agentId,
    generation: 1,
  };
  return {
    h,
    computers,
    attachment,
    context(prepareAttachedComputer = computers.prepareAttached) {
      return {
        workerEnvironmentService: {
          findSessionAttachment: () => attachment,
          assertSessionAttachment: () => {},
          touchSessionAttachment: async () => {},
          prepareAttachedComputer,
        },
      } as unknown as GatewayRequestContext;
    },
    caller(context: GatewayRequestContext) {
      return {
        agentId: attachment.agentId,
        sessionKey: attachment.sessionKey,
        operationalRunInstance: h.run,
        approvalAuthority: h.authority,
        gatewayContextResolver: () => context,
        receiptAuthority: () => {
          if (!validateAgentRunDelegatedAuthority(h.authority)) {
            throw new Error("agent tool caller authority is no longer active");
          }
        },
      };
    },
  };
}

describe("createComputerTool node resolution", () => {
  beforeEach(() => {
    listNodesMock.mockReset();
    callGatewayToolMock.mockReset();
    gatewayComputerStatusMock.mockReset();
    gatewayComputerStatusMock.mockResolvedValue({ configured: false, available: false });
    sleepMock.mockReset();
    sleepMock.mockResolvedValue(undefined);
  });

  it("takes over the selected paired node and freshly observes that same source", async () => {
    listNodesMock.mockResolvedValue([macComputerNode()]);
    callGatewayToolMock.mockImplementation(async (_method, _opts, body) =>
      body.command === "computer.act" ? { payload: { ok: true } } : screenshotPayload(),
    );
    const tool = createComputerTool();
    const result = await tool.execute("takeover", {
      action: "take_control",
      target: "node",
      node: "mac-1",
    });
    expect(
      callGatewayToolMock.mock.calls.map(([method, , body]) => [method, body.command, body.nodeId]),
    ).toEqual([
      ["node.invoke", "computer.act", "mac-1"],
      ["node.invoke", "screen.snapshot", "mac-1"],
    ]);
    expect(callGatewayToolMock.mock.calls[0]?.[2].params).toMatchObject({
      action: "__take_control",
    });
    expect(result.details).toMatchObject({ action: "take_control", node: "mac-1" });
  });

  it("takes over the selected conversation attachment through its admitted binding", async () => {
    const desktopRegistry = createDesktopSessionRegistry();
    const fixture = attachedDesktopHarness(desktopRegistry);
    const { h, computers, attachment } = fixture;
    const context = fixture.context();
    await desktopRegistry.activate({
      sourceKey: attachment.environmentId,
      ownerEpoch: attachment.ownerEpoch,
    });
    const close = vi.fn();
    desktopRegistry.attachObserver(attachment.environmentId, {
      control: true,
      ownerEpoch: attachment.ownerEpoch,
      close,
    });
    const originalInvoke = h.privateInvoke.getMockImplementation()!;
    h.privateInvoke.mockImplementation(async (invocation) => {
      const result = await originalInvoke(invocation);
      const input = parseNodeWorkerComputerInput(JSON.stringify(invocation.params));
      return result.ok && input.operation === "snapshot"
        ? { ...result, payload: screenshotPayload().payload }
        : result;
    });
    const cleanups: Array<(reason: string) => Promise<void>> = [];
    const createTool = () =>
      wrapToolWithGatewayCallerIdentity(
        createComputerTool({
          idempotencyScope: h.run.runId,
          registerRunCleanup: (registered) => {
            cleanups.push(registered);
          },
        }),
        fixture.caller(context),
      );
    const tool = createTool();
    try {
      await expect(
        tool.execute("paused", {
          action: "type",
          text: "must not type",
          environmentId: attachment.environmentId,
        }),
      ).rejects.toThrow("take_control");
      const result = await tool.execute("resume", {
        action: "take_control",
        environmentId: attachment.environmentId,
      });
      expect(close).toHaveBeenCalledExactlyOnceWith(4000, "control-taken:Agent");
      expect(result.details).toMatchObject({
        environmentId: attachment.environmentId,
        action: "take_control",
        frameId: expect.any(String),
      });
      await tool.execute("continue", { action: "type", text: "resumed" });
      const reclaimedClose = vi.fn();
      desktopRegistry.attachObserver(attachment.environmentId, {
        control: true,
        ownerEpoch: attachment.ownerEpoch,
        close: reclaimedClose,
      });
      await expect(
        createTool().execute("resume", {
          action: "take_control",
          environmentId: attachment.environmentId,
        }),
      ).rejects.toThrow("operator took control again");
      expect(reclaimedClose).not.toHaveBeenCalled();
      expect(listNodesMock).not.toHaveBeenCalled();
      expect(callGatewayToolMock).not.toHaveBeenCalled();
    } finally {
      await Promise.all(cleanups.map((cleanup) => cleanup("test-complete")));
      await computers.close();
      await desktopRegistry.stopAll();
      releaseAgentRunDelegatedAuthority(h.authority);
      resetPluginRuntimeStateForTest();
      vi.restoreAllMocks();
    }
  });

  it("keeps a bound session desktop's frames, actions, and cleanup on its transport", async () => {
    listNodesMock.mockResolvedValue([macComputerNode()]);
    callGatewayToolMock.mockResolvedValue(screenshotPayload());
    const computerUse: NonNullable<ComputerToolTransport["computerUse"]> = {
      contractVersion: 2,
      provider: { id: "fixture", label: "Fixture", generation: "generation-1" },
      actions: ["screenshot", "left_click", "get_window_state"],
      targets: ["screen", "window"],
      deliveryModes: ["foreground"],
      observations: ["image"],
      features: { recording: false, agentCursor: false, multiDisplay: false },
    };
    const resolveNode = vi.fn<ComputerToolTransport["resolveNode"]>(async (query) => {
      if (query !== undefined && query !== "session-desktop") {
        throw new Error("Computer target is bound to this session desktop");
      }
      return { nodeId: "session-desktop" };
    });
    const invoke = vi.fn<ComputerToolTransport["invoke"]>(async ({ command }) =>
      command === "screen.snapshot" ? screenshotPayload().payload : { ok: true },
    );
    let cleanup: ((reason: string) => Promise<void>) | undefined;
    const tool = createComputerTool({
      transport: { computerUse, resolveNode, invoke },
      registerRunCleanup: (registered) => {
        cleanup = registered;
      },
    });
    expect(tool.description).toContain("this session's desktop");
    expect(tool.description).toContain("get_window_state");
    const selectors = ["target", "node", "timeoutMs"];
    const schema = tool.parameters as { properties: Record<string, unknown> };
    expect(schema.properties.action).toMatchObject({
      enum: [...computerUse.actions, "wait", "take_control"],
    });
    for (const selector of selectors) {
      expect(schema.properties).not.toHaveProperty(selector);
    }

    await expect(tool.execute("invalid-click", { action: "left_click" })).rejects.toThrow(
      "coordinate [x, y] required for left_click",
    );
    expect(resolveNode).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    const screenshot = await tool.execute("observe", { action: "wait", duration: 0 });
    expect(sleepMock).toHaveBeenCalledWith(0, undefined);
    expect(screenshot.details).toMatchObject({ node: "session-desktop" });
    const frameId = (screenshot.details as { frameId: string }).frameId;
    await tool.execute("click", { action: "left_click", coordinate: [0, 0], frameId });
    await expect(
      tool.execute("wrong-desktop", { action: "screenshot", node: "mac-1" }),
    ).rejects.toThrow("bound to this session desktop");
    await expect(
      tool.execute("wrong-host", { action: "screenshot", target: "gateway" }),
    ).rejects.toThrow("bound to this session's desktop");
    expect(gatewayComputerStatusMock).not.toHaveBeenCalled();
    await cleanup?.("completion");

    expect(invoke.mock.calls.map(([request]) => request.command)).toEqual([
      "screen.snapshot",
      "computer.act",
      "screen.snapshot",
      "computer.act",
    ]);
    const snapshotRequest = invoke.mock.calls[0]?.[0];
    expect(invoke.mock.calls[1]?.[0]).toMatchObject({
      nodeId: "session-desktop",
      commandParams: {
        action: "left_click",
        displayFrameId: "display-0-frame",
        x: 0,
        y: 0,
      },
    });
    expect(invoke.mock.calls[3]?.[0]).toMatchObject({
      nodeId: "session-desktop",
      commandParams: {
        action: "__close_execution",
        executionId: snapshotRequest?.commandParams.executionId,
        reason: "completion",
      },
    });
    expect(listNodesMock).not.toHaveBeenCalled();
    expect(callGatewayToolMock).not.toHaveBeenCalled();
    expect(tool.description).toContain("this session's desktop");
    expect(tool.description).toContain("get_window_state");
    for (const selector of selectors) {
      expect(schema.properties).not.toHaveProperty(selector);
    }
    await expect(tool.execute("after-close", { action: "wait", duration: 0 })).rejects.toThrow(
      "computer: execution is closed",
    );
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("fences retained and queued calls while awaiting an in-flight capture before cleanup", async () => {
    const capture = createDeferredCore<unknown>();
    const captureStarted = createDeferredCore();
    const invoke = vi.fn<ComputerToolTransport["invoke"]>(async ({ command }) => {
      if (command === "screen.snapshot") {
        captureStarted.resolve();
        return await capture.promise;
      }
      return { ok: true };
    });
    let cleanup: ((reason: string) => Promise<void>) | undefined;
    const tool = createComputerTool({
      transport: { resolveNode: async () => ({ nodeId: "session-desktop" }), invoke },
      registerRunCleanup: (registered) => {
        cleanup = registered;
      },
    });
    if (!cleanup) {
      throw new Error("Computer execution did not register cleanup");
    }

    const first = tool.execute("capture", { action: "screenshot" });
    await captureStarted.promise;
    const queued = expect(
      tool.execute("queued", { action: "type", text: "unsafe" }),
    ).rejects.toThrow("computer: execution is closed");
    const closing = cleanup("cancellation");
    const retained = expect(
      tool.execute("retained", { action: "type", text: "unsafe" }),
    ).rejects.toThrow("computer: execution is closed");
    expect(invoke).toHaveBeenCalledOnce();
    capture.resolve(screenshotPayload().payload);
    await first;
    await Promise.all([queued, retained, closing, cleanup("cancellation")]);

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]?.[0]).toMatchObject({
      nodeId: "session-desktop",
      command: "computer.act",
      commandParams: { action: "__close_execution", reason: "cancellation" },
    });
    expect(callGatewayToolMock).not.toHaveBeenCalled();
    expect(listNodesMock).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps cleanup custody when an attached binding resolves after cancellation (close fails=%s)",
    async (closeFails) => {
      const fixture = attachedDesktopHarness();
      const { h, computers, attachment } = fixture;
      const lifetime = new AbortController();
      const closing = createDeferredCore<PromiseSettledResult<void>>();
      let cleanup: ((reason: string) => Promise<void>) | undefined;
      const failure = new Error("attached desktop close failed");
      const close = vi.fn<PreparedWorkerComputer["close"]>();
      const context = fixture.context(async (authority) => {
        const prepared = await computers.prepareAttached(authority);
        if (!prepared) {
          throw new Error("Expected attached computer");
        }
        const originalClose = prepared.close;
        close.mockImplementation(async (reason) => {
          if (closeFails && reason === "execution-complete") {
            throw failure;
          }
          await originalClose(reason);
        });
        prepared.close = close;
        const originalBind = prepared.bind.bind(prepared);
        prepared.bind = (run) => {
          const transport = originalBind(run);
          return {
            ...transport,
            resolveNode: (query, signal) => {
              const resolved = transport.resolveNode(query, signal);
              void resolved.then(
                () =>
                  queueMicrotask(() => {
                    lifetime.abort();
                    if (!cleanup) {
                      closing.resolve({
                        status: "rejected",
                        reason: new Error("Computer cleanup was not registered"),
                      });
                      return;
                    }
                    void cleanup("cancellation").then(
                      () => closing.resolve({ status: "fulfilled", value: undefined }),
                      (reason: unknown) => closing.resolve({ status: "rejected", reason }),
                    );
                  }),
                (reason: unknown) => closing.resolve({ status: "rejected", reason }),
              );
              return resolved;
            },
          };
        };
        return prepared;
      });
      const tool = wrapToolWithGatewayCallerIdentity(
        createComputerTool({
          registerRunCleanup: (registered) => {
            cleanup = registered;
          },
        }),
        {
          ...fixture.caller(context),
          approvalSignals: [lifetime.signal],
        },
      );
      try {
        if (!cleanup) {
          throw new Error("Computer execution did not register cleanup");
        }
        await expect(
          tool.execute(
            "pending-binding",
            {
              action: "type",
              text: "must not reach the desktop",
              environmentId: attachment.environmentId,
            },
            lifetime.signal,
          ),
        ).rejects.toThrow("computer: execution is closed");
        const outcome = await closing.promise;
        await cleanup("cancellation").catch(() => {});

        expect(h.nativeExecutionIds).toEqual([]);
        expect.soft(close).toHaveBeenCalledExactlyOnceWith("execution-complete");
        expect.soft(outcome).toMatchObject(
          closeFails
            ? {
                status: "rejected",
                reason: { message: "computer: session desktop cleanup failed", errors: [failure] },
              }
            : { status: "fulfilled" },
        );
        if (!closeFails) {
          const closedBeforeEnvironmentStop = close.mock.calls.length;
          await computers.closeEnvironment(attachment.environmentId, attachment.ownerEpoch);
          expect.soft(close.mock.calls.length - closedBeforeEnvironmentStop).toBe(0);
        }
      } finally {
        await computers.close();
        releaseAgentRunDelegatedAuthority(h.authority);
        resetPluginRuntimeStateForTest();
        vi.restoreAllMocks();
      }
    },
  );

  it.each([
    { firstAction: "left_click", nextAction: "left_click", preparations: 2, closeFails: false },
    { firstAction: "left_click", nextAction: "screenshot", preparations: 2, closeFails: false },
    { firstAction: "left_click", nextAction: "screenshot", preparations: 2, closeFails: true },
    { firstAction: "type", nextAction: "type", preparations: 0, closeFails: false },
    { firstAction: "type", nextAction: "screenshot", preparations: 1, closeFails: false },
    { firstAction: "screenshot", nextAction: "screenshot", preparations: 1, closeFails: false },
  ] as const)(
    "prepares only valid input and releases each owner for $firstAction then $nextAction (close fails=$closeFails)",
    async ({ firstAction, nextAction, preparations: expectedPreparations, closeFails }) => {
      const fixture = attachedDesktopHarness();
      const { h, computers, attachment } = fixture;
      const preparations: PreparedWorkerComputer[] = [];
      const closeAttempts = vi.fn<(index: number, reason: string) => void>();
      const failure = new Error("unused attached desktop close failed");
      const context = fixture.context(async (authority) => {
        const prepared = await computers.prepareAttached(authority);
        if (!prepared) {
          throw new Error("Expected attached computer");
        }
        const index = preparations.length;
        preparations.push(prepared);
        const originalClose = prepared.close.bind(prepared);
        prepared.close = async (reason) => {
          closeAttempts(index, reason);
          if (closeFails && index === 1 && reason === "execution-complete") {
            throw failure;
          }
          await originalClose(reason);
        };
        return prepared;
      });
      const originalInvoke = h.privateInvoke.getMockImplementation();
      if (!originalInvoke) {
        throw new Error("Expected native computer transport");
      }
      h.privateInvoke.mockImplementation(async (invocation) => {
        const result = await originalInvoke(invocation);
        const input = parseNodeWorkerComputerInput(JSON.stringify(invocation.params));
        if (result.ok && input.operation === "capabilities") {
          return {
            ...result,
            payload: { ...COMPUTER_USE, actions: ["screenshot", "type", "left_click"] },
          };
        }
        return result.ok && input.operation === "snapshot"
          ? { ...result, payload: screenshotPayload().payload }
          : result;
      });
      let cleanup: ((reason: string) => Promise<void>) | undefined;
      const tool = wrapToolWithGatewayCallerIdentity(
        createComputerTool({
          registerRunCleanup: (registered) => {
            cleanup = registered;
          },
        }),
        fixture.caller(context),
      );
      try {
        if (!cleanup) {
          throw new Error("Computer execution did not register cleanup");
        }
        const execute = async (action: "type" | "left_click" | "screenshot", callId: string) => {
          const input = {
            action,
            environmentId: attachment.environmentId,
            ...(action === "type" ? { text: "" } : {}),
            ...(action === "left_click" ? { coordinate: [0, 0] } : {}),
          };
          expect(Value.Check(tool.parameters, input)).toBe(true);
          if (action !== "screenshot") {
            await expect(tool.execute(callId, input)).rejects.toThrow(
              action === "type" ? "text required for type" : "no screenshot of this computer",
            );
            return;
          }
          const result = await tool.execute(callId, input);
          expect(result.content.some((part) => part.type === "image")).toBe(true);
          expect(result.details).toMatchObject({
            node: h.state.node.nodeId,
            environmentId: attachment.environmentId,
          });
        };
        await execute(firstAction, "first");
        expect(preparations).toHaveLength(firstAction === "type" ? 0 : 1);
        const readOperations = () =>
          h.privateInvoke.mock.calls
            .map(([invocation]) => parseNodeWorkerComputerInput(JSON.stringify(invocation.params)))
            .map((input) => input.operation);
        if (firstAction === "type") {
          expect(readOperations()).toEqual([]);
        }
        if (firstAction !== "screenshot") {
          expect(h.nativeExecutionIds).toEqual([]);
        }

        await execute(nextAction, "next");
        expect.soft(preparations).toHaveLength(expectedPreparations);
        expect
          .soft(readOperations().filter((operation) => operation === "capabilities"))
          .toHaveLength(expectedPreparations);
        const expectedOperations = [firstAction, nextAction]
          .filter((action) => action === "screenshot")
          .map(() => "snapshot");
        const operations = () =>
          readOperations().filter((operation) => operation !== "capabilities");
        expect(operations()).toEqual(expectedOperations);
        if (closeFails) {
          await expect.soft(cleanup("completed")).rejects.toMatchObject({
            message: "computer: session desktop cleanup failed",
            errors: [failure],
          });
        } else {
          await cleanup("completed");
        }
        await cleanup("completed").catch(() => {});

        expect
          .soft(closeAttempts.mock.calls.map(([index]) => index).toSorted((a, b) => a - b))
          .toEqual(preparations.map((_prepared, index) => index));
        expect(operations()).toEqual(
          expectedOperations.length ? [...expectedOperations, "close"] : [],
        );
        if (expectedOperations.length) {
          expect(h.nativeExecutionIds).toHaveLength(expectedOperations.length + 1);
          expect(new Set(h.nativeExecutionIds).size).toBe(1);
        }
        const closesBeforeEnvironmentStop = closeAttempts.mock.calls.length;
        await computers.closeEnvironment(attachment.environmentId, attachment.ownerEpoch);
        expect
          .soft(closeAttempts.mock.calls.length - closesBeforeEnvironmentStop)
          .toBe(closeFails ? 1 : 0);
      } finally {
        await computers.close();
        releaseAgentRunDelegatedAuthority(h.authority);
        resetPluginRuntimeStateForTest();
        vi.restoreAllMocks();
      }
    },
  );

  it.each(["paired", "session"] as const)(
    "reports cleanup failure only to the bound owner of a %s desktop",
    async (targetScope) => {
      const failure = new Error("desktop disconnected during cleanup");
      listNodesMock.mockResolvedValue([macComputerNode()]);
      callGatewayToolMock.mockImplementation(async (_method, _opts, body) => {
        if (body.command === "computer.act") {
          throw failure;
        }
        return screenshotPayload();
      });
      const invoke = vi.fn<ComputerToolTransport["invoke"]>(async ({ command }) => {
        if (command === "computer.act") {
          throw failure;
        }
        return screenshotPayload().payload;
      });
      let cleanup: ((reason: string) => Promise<void>) | undefined;
      const tool = createComputerTool({
        transport:
          targetScope === "session"
            ? { resolveNode: async () => ({ nodeId: "session-desktop" }), invoke }
            : undefined,
        registerRunCleanup: (registered) => {
          cleanup = registered;
        },
      });
      if (!cleanup) {
        throw new Error("Computer execution did not register cleanup");
      }
      await tool.execute("observe", { action: "screenshot" });

      if (targetScope === "session") {
        await expect(cleanup("completion")).rejects.toMatchObject({
          message: "computer: session desktop cleanup failed",
          errors: [failure],
        });
      } else {
        await expect(cleanup("completion")).resolves.toBeUndefined();
      }
    },
  );

  it.each([
    {
      name: "no computer-capable node is connected",
      nodes: [
        macComputerNode({ connected: false }),
        { nodeId: "phone", platform: "ios", connected: true, commands: [] },
      ],
      node: undefined,
      error: /no connected computer-capable node/,
    },
    ...["requested-desktop", "Requested-Desktop"].map((nodeId) => ({
      name: `ineligible id ${nodeId} takes precedence over an eligible display name`,
      nodes: [
        macComputerNode({ nodeId, displayName: "Disabled", commands: ["screen.snapshot"] }),
        macComputerNode({ nodeId: "mac-ready", displayName: "requested-desktop" }),
      ],
      node: "requested-desktop",
      error: /node "requested-desktop" is not computer-capable.*eligible node ids: mac-ready/,
    })),
    {
      name: "an eligible display name is ambiguous across current clients",
      nodes: [
        macComputerNode({
          nodeId: "mac-a",
          displayName: "Shared Desktop",
          clientId: "openclaw-macos",
        }),
        macComputerNode({ nodeId: "mac-b", displayName: "Shared Desktop", clientId: "node-host" }),
      ],
      node: "Shared Desktop",
      error:
        /ambiguous node: Shared Desktop.*node=mac-a.*node=mac-b.*eligible computer-capable node ids: mac-a, mac-b/,
    },
    {
      name: "several computer-capable nodes require an explicit selector",
      nodes: [macComputerNode({ nodeId: "mac-a" }), macComputerNode({ nodeId: "mac-b" })],
      node: undefined,
      error: /multiple computer-capable nodes connected; pass node explicitly: mac-a, mac-b/,
    },
    {
      name: "computer.act without screen.snapshot is ineligible",
      nodes: [
        { nodeId: "desktop-1", platform: "windows", connected: true, commands: ["computer.act"] },
      ],
      node: "desktop-1",
      error: /advertising computer\.act and screen\.snapshot/,
    },
  ])("rejects selection when $name", async ({ nodes, node, error }) => {
    listNodesMock.mockResolvedValue(nodes);
    const tool = createComputerTool();
    await expect(tool.execute("call", { action: "screenshot", node })).rejects.toThrow(error);
    expect(callGatewayToolMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      node: "Studio Desktop",
      nodes: [
        macComputerNode({ nodeId: "mac-other", displayName: "Other Desktop" }),
        macComputerNode({ nodeId: "mac-ready", displayName: "Studio Desktop" }),
      ],
    },
    {
      node: "mac-ready",
      nodes: [
        macComputerNode({ nodeId: "mac-ready", displayName: "Studio" }),
        macComputerNode({ nodeId: "mac-off", displayName: "mac-ready", commands: [] }),
      ],
    },
  ])("resolves eligible selector $node without redirecting it", async ({ nodes, node }) => {
    listNodesMock.mockResolvedValue(nodes);
    callGatewayToolMock.mockResolvedValue(screenshotPayload());
    const tool = createComputerTool();

    await expect(tool.execute("call", { action: "screenshot", node })).resolves.toBeDefined();
    expect(callGatewayToolMock).toHaveBeenCalledWith(
      "node.invoke",
      expect.anything(),
      expect.objectContaining({ nodeId: "mac-ready", command: "screen.snapshot" }),
      { signal: undefined },
    );
  });

  it("prepares blank selectors before validation and resolves a capable Windows node", async () => {
    listNodesMock.mockResolvedValue([macComputerNode({ platform: "windows" })]);
    callGatewayToolMock.mockResolvedValue(screenshotPayload());
    for (const selectors of [
      {},
      { target: "", node: "", environmentId: "" },
      { target: " \t", node: "\n", environmentId: "  " },
    ]) {
      const tool = createComputerTool();
      const args = { action: "screenshot", ...selectors };
      const prepared = tool.prepareArguments?.(args) ?? args;
      expect(Value.Check(tool.parameters, prepared)).toBe(true);
      const result = await tool.execute("call", prepared);
      expect(result.content).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "image" })]),
      );
      expect(callGatewayToolMock).toHaveBeenLastCalledWith(
        "node.invoke",
        expect.anything(),
        expect.objectContaining({ nodeId: "mac-1", command: "screen.snapshot" }),
        { signal: undefined },
      );
    }
  });
});
