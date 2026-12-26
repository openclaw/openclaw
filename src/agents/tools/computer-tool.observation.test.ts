import { createHash } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getImageMetadata } from "../../media/image-ops.js";
import { createSolidPngBuffer } from "../../plugin-sdk/test-helpers/image-fixtures.js";
import type { ComputerActResult } from "../../plugins/computer-use-contract.js";
import { extractToolErrorMessage } from "../embedded-agent-tool-results.js";
import type { ComputerToolTransport } from "./computer-tool-shared.js";
import {
  createVisionComputerTool,
  resetComputerToolMocks,
  sleepMock,
  TINY_PNG_BASE64,
  v2Descriptor,
} from "./computer-tool.test-helpers.js";

const actionResult: ComputerActResult = {
  ok: true,
  effect: "confirmed",
  details: { route: "accessibility_action", deliveryMode: "background", evidence: "verified" },
};

function observationResult(index: number): ComputerActResult {
  return {
    ok: true,
    observation: {
      kind: "window",
      observationId: `observation-${index}`,
      elements: [
        {
          elementRef: `element-${index}`,
          role: "button",
          label: "Save",
          bounds: { x: 0, y: 0, width: 1, height: 1 },
        },
      ],
      base64: TINY_PNG_BASE64,
      format: "png",
      width: 1,
      height: 1,
    },
    details: { coordinateSpace: "image-pixels" },
  };
}

function createObservedTool(
  options: {
    inline?: boolean;
    followUp?: () => ComputerActResult;
  } = {},
) {
  let observations = 0;
  let mutations = 0;
  const cache = new Map<string, ComputerActResult>();
  const computerUse = v2Descriptor(["get_window_state", "left_click"]);
  const invoke = vi.fn<ComputerToolTransport["invoke"]>(async (request) => {
    if (request.command !== "computer.act") {
      throw new Error("Unexpected desktop capture");
    }
    const key = request.idempotencyKey!;
    const cached = cache.get(key);
    if (cached) {
      return cached;
    }
    let result: ComputerActResult;
    if (request.commandParams.action === "get_window_state") {
      observations += 1;
      result =
        observations > 1 && options.followUp ? options.followUp() : observationResult(observations);
    } else {
      expect(request.commandParams).toMatchObject({
        action: "left_click",
        windowRef: "window-1",
        observationId: `observation-${observations}`,
      });
      if (request.commandParams.elementRef) {
        expect(request.commandParams.elementRef).toBe(`element-${observations}`);
      }
      mutations += 1;
      result = options.inline
        ? { ...observationResult(++observations), ...actionResult }
        : actionResult;
    }
    cache.set(key, result);
    return result;
  });
  const tool = createVisionComputerTool({
    idempotencyScope: "run-1",
    transport: {
      computerUse,
      resolveNode: async () => ({ nodeId: "desktop-1", computerUse }),
      invoke,
    },
  });
  const observe = () =>
    tool.execute("observe", { action: "get_window_state", windowRef: "window-1" });
  const click = (index: number, callId = `click-${index}`, signal?: AbortSignal) =>
    tool.execute(
      callId,
      {
        action: "left_click",
        windowRef: "window-1",
        observationId: `observation-${index}`,
        elementRef: `element-${index}`,
        deliveryMode: "background",
      },
      signal,
    );
  return { tool, invoke, observe, click, counts: () => ({ observations, mutations }) };
}

describe("computer targeted action observations", () => {
  beforeEach(resetComputerToolMocks);

  it("keeps window screenshots by default and supports text-only reads for batches", async () => {
    const computerUse = v2Descriptor(["get_window_state", "run_steps", "bring_to_front"]);
    let reads = 0;
    const invoke = vi.fn<ComputerToolTransport["invoke"]>(async ({ commandParams }) => {
      const result = observationResult(++reads);
      if (commandParams.includeScreenshot === false || commandParams.action === "run_steps") {
        delete result.observation!.base64;
      }
      return result;
    });
    const tool = createVisionComputerTool({
      transport: {
        computerUse,
        resolveNode: async () => ({ nodeId: "desk", computerUse }),
        invoke,
      },
    });
    const windowRef = "editor";
    const observationId = "observation-1";
    const initial = await tool.execute("read", {
      action: "get_window_state",
      windowRef,
      includeScreenshot: false,
    });
    expect(initial.content.some((b) => b.type === "image")).toBe(false);
    const steps = [{ type: " title ", elementRef: "element-1" }, { click: "element-1" }];
    await expect(
      tool.execute("bad", {
        action: "run_steps",
        windowRef,
        observationId,
        steps: [{ type: "no target" }],
      }),
    ).rejects.toThrow("run_steps");
    await expect(
      tool.execute("misplaced", {
        action: "run_steps",
        windowRef,
        observationId,
        elementRef: "element-1",
        steps,
      }),
    ).rejects.toThrow("run_steps");
    invoke.mockResolvedValueOnce({
      ...observationResult(2),
      ok: false,
      details: { displayText: "private receipt", failedStep: 2, recovery: "Check the window." },
    });
    const stopped = await tool.execute("batch", {
      action: "run_steps",
      windowRef,
      observationId,
      steps,
    });
    expect(extractToolErrorMessage(stopped)).toBe("Step 2 failed. Check the window.");
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]?.[0].commandParams).toMatchObject({
      windowRef,
      observationId,
      steps,
    });
    await expect(
      tool.execute("stale", { action: "run_steps", windowRef, observationId, steps }),
    ).rejects.toThrow("COMPUTER_STALE_OBSERVATION");
    invoke
      .mockResolvedValueOnce({ ok: false, details: { failedStep: 1 } })
      .mockRejectedValueOnce(new Error("window closed"));
    const failed = await tool.execute("closed", {
      action: "run_steps",
      windowRef,
      observationId: "observation-2",
      steps,
    });
    expect(failed.details).toMatchObject({ ok: false, result: { details: { failedStep: 1 } } });
    expect(extractToolErrorMessage(failed)).toBe(
      "Batch failed. Check the window before continuing.",
    );
    const image = await tool.execute("pixels", { action: "get_window_state", windowRef });
    expect(image.content.some((b) => b.type === "image")).toBe(true);
  });

  it("invalidates old frames and targeted refs before taking control", async () => {
    const computerUse = v2Descriptor(["screenshot", "get_window_state", "left_click"]);
    const invoke = vi.fn<ComputerToolTransport["invoke"]>(async (request) => {
      if (request.command === "screen.snapshot") {
        return {
          format: "png",
          width: 1,
          height: 1,
          base64: TINY_PNG_BASE64,
          displayFrameId: "frame",
        };
      }
      return request.commandParams.action === "get_window_state"
        ? observationResult(1)
        : { ok: true };
    });
    const tool = createVisionComputerTool({
      contextEpoch: { value: 0 },
      transport: {
        computerUse,
        resolveNode: async () => ({ nodeId: "desktop-1", computerUse }),
        invoke,
      },
    });
    await tool.execute("window", { action: "get_window_state", windowRef: "window-1" });
    const before = await tool.execute("before", { action: "screenshot" });
    await tool.execute("takeover", { action: "take_control" });
    if (!isRecord(before.details)) {
      throw new Error("Expected screenshot details");
    }
    invoke.mockClear();
    await expect(
      tool.execute("old-frame", {
        action: "left_click",
        frameId: before.details.frameId,
        coordinate: [0, 0],
      }),
    ).rejects.toThrow("frameId does not match");
    await expect(
      tool.execute("old-element", {
        action: "left_click",
        windowRef: "window-1",
        elementRef: "element-1",
        observationId: "observation-1",
      }),
    ).rejects.toThrow("fresh observation");
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    { observation: "list_windows", tracked: true, response: "text", keeps: true },
    { observation: "list_windows", tracked: false, response: "text", keeps: true },
    { observation: "list_windows", tracked: true, response: "failure", keeps: false },
    { observation: "get_cursor_position", tracked: false, response: "text", keeps: true },
    { observation: "get_window_state", tracked: true, response: "text", keeps: true },
    { observation: "get_window_state", tracked: true, response: "image", keeps: false },
  ] as const)(
    "binds desktop coordinates after $observation (tracked $tracked, response $response)",
    async ({ observation, tracked, response, keeps }) => {
      const image = response === "image";
      const computerUse = v2Descriptor([
        "screenshot",
        "list_windows",
        "get_cursor_position",
        "get_window_state",
        "left_click",
      ]);
      const invoke = vi.fn<ComputerToolTransport["invoke"]>(async (request) => {
        if (request.command === "screen.snapshot") {
          return {
            format: "png",
            width: 1,
            height: 1,
            base64: TINY_PNG_BASE64,
            displayFrameId: "frame",
          };
        }
        if (request.commandParams.action !== "get_window_state") {
          return { ok: response !== "failure" };
        }
        const result = observationResult(1);
        if (!image) {
          delete result.observation!.base64;
        }
        return result;
      });
      const tool = createVisionComputerTool({
        ...(tracked ? { contextEpoch: { value: 0 } } : {}),
        transport: {
          computerUse,
          resolveNode: async () => ({ nodeId: "desktop-1", computerUse }),
          invoke,
        },
      });
      const shot = await tool.execute("shot", { action: "screenshot" });
      if (!isRecord(shot.details)) {
        throw new Error("Expected screenshot details");
      }
      await tool.execute("read", {
        action: observation,
        ...(observation === "get_window_state"
          ? { windowRef: "window-1", includeScreenshot: image }
          : {}),
      });
      invoke.mockClear();
      const click = tool.execute("click", {
        action: "left_click",
        frameId: shot.details.frameId,
        coordinate: [0, 0],
      });
      if (!keeps) {
        await expect(click).rejects.toThrow("no screenshot of this computer");
        expect(invoke).not.toHaveBeenCalled();
        return;
      }
      await click;
      expect(invoke.mock.calls[0]?.[0]).toMatchObject({
        command: "computer.act",
        commandParams: { action: "left_click", displayFrameId: "frame" },
      });
    },
  );

  it("returns fresh refs and preserves input evidence without an extra model observation turn", async () => {
    const fixture = createObservedTool();
    await fixture.observe();
    const result = await fixture.click(1);

    expect(result.content.map((block) => block.type)).toEqual(["text", "text", "image"]);
    expect(result.content[0]).toEqual({
      type: "text",
      text: JSON.stringify({ action: "left_click", ...actionResult }),
    });
    expect(result.content[1]).toEqual({
      type: "text",
      text: JSON.stringify({
        action: "get_window_state",
        ...observationResult(2),
        observation: { ...observationResult(2).observation, base64: "[image]" },
      }),
    });
    expect(result.details).toMatchObject({
      action: "left_click",
      result: actionResult,
      followUpObservation: {
        observation: { observationId: "observation-2" },
        details: { coordinateSpace: "image-pixels" },
      },
    });
    await fixture.click(2, "click-1:observation");
    expect(fixture.counts()).toEqual({ observations: 3, mutations: 2 });
    expect(sleepMock).toHaveBeenCalledTimes(2);
    expect(sleepMock).toHaveBeenCalledWith(500, undefined);

    const requests = fixture.invoke.mock.calls.map(([request]) => request);
    const mutationRequest = expectDefined(requests[1], "first input request");
    const observationRequest = expectDefined(requests[2], "automatic observation request");
    const mutationKey = `computer.act:v2:${createHash("sha256")
      .update(JSON.stringify(["run-1", "", "click-1", "computer.act"]))
      .digest("hex")}`;
    expect(mutationRequest.idempotencyKey).toBe(mutationKey);
    expect(observationRequest.idempotencyKey).toMatch(/^computer\.observation:v2:/);
    expect(new Set(requests.map((request) => request.idempotencyKey)).size).toBe(5);
    expect(observationRequest.commandParams).toEqual({
      action: "get_window_state",
      executionId: mutationRequest.commandParams.executionId,
      windowRef: "window-1",
    });
    await expect(fixture.click(1, "stale")).rejects.toThrow("COMPUTER_STALE_OBSERVATION");
    expect(fixture.counts().mutations).toBe(2);
  });

  it("keeps direct and inline observations unchanged and avoids an additional read", async () => {
    const fixture = createObservedTool({ inline: true });
    const direct = await fixture.observe();
    expect(direct.content[0]).toEqual({
      type: "text",
      text: JSON.stringify({
        action: "get_window_state",
        ...observationResult(1),
        observation: { ...observationResult(1).observation, base64: "[image]" },
      }),
    });
    const inline = await fixture.click(1);
    expect(inline.content.map((block) => block.type)).toEqual(["text", "image"]);
    expect(inline.details).toMatchObject({
      action: "left_click",
      result: { ...actionResult, observation: { observationId: "observation-2" } },
    });
    expect(inline.details).not.toHaveProperty("followUpObservation");
    expect(fixture.invoke).toHaveBeenCalledTimes(2);
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it.each(["image-pixels", "global-logical-points"] as const)(
    "binds the automatic observation's resized image using %s",
    async (coordinateSpace) => {
      const width = 1568;
      const height = 784;
      const fixture = createObservedTool({
        followUp: () => ({
          ...observationResult(2),
          observation: {
            ...observationResult(2).observation!,
            base64: createSolidPngBuffer(width, height, { r: 70, g: 125, b: 180 }).toString(
              "base64",
            ),
            width,
            height,
          },
          details: { coordinateSpace },
        }),
      });
      await fixture.observe();
      const result = await fixture.click(1);
      const image = result.content.find((block) => block.type === "image");
      if (!image) {
        throw new Error("Missing automatic window observation image");
      }
      const dimensions = await getImageMetadata(Buffer.from(image.data, "base64"));
      if (!dimensions) {
        throw new Error("Missing automatic window observation dimensions");
      }
      expect(dimensions.width).toBeLessThan(width);
      const coordinate: [number, number] = [
        Math.floor(dimensions.width / 2),
        Math.floor(dimensions.height / 2),
      ];
      await fixture.tool.execute("next-pixel", {
        action: "left_click",
        windowRef: "window-1",
        observationId: "observation-2",
        coordinate,
      });
      const [coordinateRequest] = expectDefined(fixture.invoke.mock.calls[3], "coordinate input");
      const sent = coordinateRequest.commandParams;
      expect(sent.x).toBeCloseTo(
        coordinate[0] * (coordinateSpace === "image-pixels" ? width / dimensions.width : 1),
      );
      expect(sent.y).toBeCloseTo(
        coordinate[1] * (coordinateSpace === "image-pixels" ? height / dimensions.height : 1),
      );
    },
  );

  it.each([
    [
      "rejected",
      () => {
        throw new Error("window closed");
      },
    ],
    [
      "read aborted",
      () => {
        throw new DOMException("read cancelled", "AbortError");
      },
    ],
    ["missing observation", () => ({ ok: true })],
    ["unsuccessful", () => ({ ok: false, details: { reason: "unavailable" } })],
  ] as const)(
    "preserves input success after a %s follow-up and expires old refs",
    async (_name, followUp) => {
      const fixture = createObservedTool({ followUp });
      await fixture.observe();
      const result = await fixture.click(1, "click", new AbortController().signal);
      expect(result.details).toMatchObject({ action: "left_click", result: actionResult });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining("follow-up observation failed:"),
      });
      await expect(fixture.click(1, "stale")).rejects.toThrow("COMPUTER_STALE_OBSERVATION");
      expect(fixture.counts()).toEqual({ observations: 2, mutations: 1 });
    },
  );

  it("keeps caller cancellation authoritative without repeating input", async () => {
    const controller = new AbortController();
    const fixture = createObservedTool({
      followUp: () => {
        controller.abort(new Error("caller cancelled"));
        controller.signal.throwIfAborted();
        return observationResult(2);
      },
    });
    await fixture.observe();
    await expect(fixture.click(1, "click", controller.signal)).rejects.toThrow("caller cancelled");
    expect(fixture.counts()).toEqual({ observations: 2, mutations: 1 });
  });

  it.each([
    {
      name: "screen input",
      input: { action: "key", text: "Return" },
      actions: ["key", "get_window_state"],
    },
    {
      name: "unavailable window observation",
      input: { action: "key", text: "Return", windowRef: "window-1" },
      actions: ["key"],
    },
    {
      name: "browser preparation",
      input: { action: "browser_prepare", windowRef: "window-1" },
      actions: ["browser_prepare", "get_window_state"],
    },
  ] as const)("retains desktop capture for $name", async ({ input, actions }) => {
    const computerUse = v2Descriptor(["screenshot", ...actions]);
    const invoke = vi.fn<ComputerToolTransport["invoke"]>(async (request) =>
      request.command === "computer.act"
        ? actionResult
        : {
            format: "png",
            base64: TINY_PNG_BASE64,
            displayFrameId: "display-1",
            width: 1,
            height: 1,
          },
    );
    const tool = createVisionComputerTool({
      transport: {
        computerUse,
        resolveNode: async () => ({ nodeId: "desktop-1", computerUse }),
        invoke,
      },
    });
    const result = await tool.execute("input", input);
    expect(invoke.mock.calls.map(([request]) => request.command)).toEqual([
      "computer.act",
      "screen.snapshot",
    ]);
    expect(result.content.some((block) => block.type === "image")).toBe(true);
    expect(sleepMock).toHaveBeenCalledWith(500, undefined);
  });
});
