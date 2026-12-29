import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withTestTimeout } from "../../test/helpers/promise.js";
import { createOwnedTestInstance } from "../plugins/plugin-instance.test-support.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createNodeMeetingRealtimeAudioTransport } from "./realtime-node-audio-transport.js";

function createTransport(
  invoke: ReturnType<typeof vi.fn>,
  options: { outputGenerationSupported?: boolean; audioPullMaxMs?: number } = {},
) {
  const transport = createNodeMeetingRealtimeAudioTransport({
    runtime: { nodes: { invoke } } as never,
    nodeId: "node-1",
    bridgeId: "bridge-1",
    audioPullMaxMs: options.audioPullMaxMs,
    logger: { warn: vi.fn(), debug: vi.fn() } as never,
    commandName: "meeting.chrome",
    logScope: "[meeting]",
    logPrefix: "node",
  });
  Reflect.set(
    transport,
    Symbol.for("openclaw.internal.meeting-node-output-generation.v1"),
    options.outputGenerationSupported === true,
  );
  return transport;
}

function expectCommand(invoke: ReturnType<typeof vi.fn>, nth: number, params: object) {
  expect(invoke).toHaveBeenNthCalledWith(nth, expect.objectContaining({ params }));
}

function blockedOutput(stopReleases = false) {
  const started = createDeferredCore();
  const released = createDeferredCore();
  const invoke = vi.fn(async ({ params }: { params: { action: string } }) => {
    if (params.action === "pushAudio") {
      started.resolve();
      await released.promise;
    } else if (stopReleases && params.action === "stop") {
      released.resolve();
    }
    return { ok: true };
  });
  return { invoke, started, released };
}

describe("node meeting realtime audio transport", () => {
  afterEach(() => vi.useRealTimers());

  it.each([false, true])("handles malformed input (persistent errors=%s)", async (fatal) => {
    vi.useFakeTimers();
    let pullCount = 0;
    const idlePull = createDeferredCore<object>();
    const audio = Buffer.from([5, 4, 3]);
    const invoke = vi.fn(async ({ params }: { params: { action: string } }) => {
      if (params.action !== "pullAudio") {
        idlePull.resolve({});
        return { ok: true };
      }
      pullCount += 1;
      if (fatal || pullCount === 1) {
        return { base64: "not-base64!" };
      }
      if (pullCount === 2) {
        return { base64: audio.toString("base64") };
      }
      return idlePull.promise;
    });
    const transport = createTransport(invoke);
    const onFatal = vi.fn();
    const onAudio = vi.fn();
    transport.onFatal(onFatal);
    transport.startInput(onAudio);
    await vi.advanceTimersByTimeAsync(fatal ? 1_000 : 250);
    await vi.waitFor(() => expect(fatal ? onFatal : onAudio).toHaveBeenCalledOnce());
    if (fatal) {
      expect(onAudio).not.toHaveBeenCalled();
    } else {
      expect(onAudio).toHaveBeenCalledWith(audio);
    }
    expect(transport.getHealth?.()).toMatchObject({
      consecutiveInputErrors: fatal ? 5 : 0,
      lastInputError: fatal ? "pullAudio base64 must be a valid audio payload" : undefined,
    });

    await transport.stop();
  });

  it("keeps pulling after the joining request has responded", async () => {
    let responded = false;
    const join = {
      isWebchatConnect: () => false,
      signal: new AbortController().signal,
      hasCurrentClientAuthority: () => !responded,
    };
    const pulls: ReturnType<typeof createDeferredCore<object>>[] = [];
    const invoke = vi.fn(async ({ params }: { params: { action: string } }) => {
      if (getPluginRuntimeGatewayRequestScope()?.hasCurrentClientAuthority?.() === false) {
        throw new Error("Gateway client authority closed before dispatching node.invoke.");
      }
      if (params.action !== "pullAudio") {
        return {};
      }
      pulls.push(createDeferredCore<object>());
      return await pulls.at(-1)!.promise;
    });
    const owner = createOwnedTestInstance("meeting-owner");
    const transport = withPluginRuntimeGatewayRequestScope(join, () =>
      owner.run(() => {
        const created = createTransport(invoke);
        created.startInput(vi.fn());
        return created;
      }),
    );
    await vi.waitFor(() => expect(pulls).toHaveLength(1));
    responded = true;
    pulls.shift()?.resolve({});
    await vi.waitFor(() => expect(pulls).toHaveLength(1));
    pulls.shift()?.resolve({});
    await transport.stop();
  });

  it.each([
    { configured: undefined, max: undefined, wait: 250, rpc: 2000 },
    { configured: 3000, max: undefined, wait: 2000, rpc: 3750 },
    { configured: 3000, max: 125, wait: 125, rpc: 1875 },
    { configured: 3000, max: 4500, wait: 3000, rpc: 4750 },
  ])(
    "allows transport grace after a $wait ms audio pull",
    async ({ configured, max, wait, rpc }) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ "meeting-bot.realtime-node-audio-transport": configured }),
      );
      const invoke = vi.fn(async () => ({ closed: true }));
      const transport = createTransport(invoke, { audioPullMaxMs: max });
      try {
        transport.startInput(vi.fn());
        await setImmediate();
        expect(invoke).toHaveBeenCalledWith(
          expect.objectContaining({
            params: expect.objectContaining({ action: "pullAudio", timeoutMs: wait }),
            timeoutMs: rpc,
          }),
        );
      } finally {
        vi.unstubAllEnvs();
        await transport.stop();
      }
    },
  );

  it("cannot verify stopped output from a pending input pull", async () => {
    const pendingPull = createDeferredCore<{ base64: string }>();
    const invoke = vi.fn(async ({ params }: { params: { action: string } }) =>
      params.action === "pullAudio" ? pendingPull.promise : {},
    );
    const transport = createTransport(invoke);
    const output = Buffer.alloc(80 * 240 * 2);
    for (let sample = 0; sample < output.byteLength / 2; sample += 1) {
      const amplitude = 400 + ((Math.floor(sample / 240) * 7919) % 12_000);
      output.writeInt16LE(sample % 2 === 0 ? amplitude : -amplitude, sample * 2);
    }
    await transport.writeOutput(output);
    const health = transport.getHealth?.();
    const onAudio = vi.fn();
    transport.startInput(onAudio);
    await transport.stop();
    pendingPull.resolve({ base64: output.toString("base64") });
    await setImmediate();

    expect(transport.getHealth?.()).toEqual(health);
    expect(onAudio).not.toHaveBeenCalled();
  });

  it.each([
    ["serializes legacy clear", false, "clear"],
    ["clears generation-aware output immediately", true, "clear"],
    ["stops legacy output without waiting", false, "stop"],
  ] as const)("%s", async (_label, generations, action) => {
    const { invoke, started, released } = blockedOutput(action === "stop");
    const transport = createTransport(invoke, { outputGenerationSupported: generations });
    const pushing = transport.writeOutput(Buffer.from([1, 2, 3]));
    const clearing = generations ? undefined : transport.clearOutput();
    await withTestTimeout(started.promise, 1_000, "output push did not start");
    if (generations) {
      expectCommand(
        invoke,
        1,
        expect.objectContaining({ action: "pushAudio", outputGeneration: 0 }),
      );
      await transport.clearOutput();
      expectCommand(invoke, 2, { action: "clearAudio", bridgeId: "bridge-1", outputGeneration: 1 });
    } else {
      await setImmediate();
      expect(invoke).toHaveBeenCalledTimes(1);
      if (action === "clear") {
        expectCommand(invoke, 1, {
          action: "pushAudio",
          bridgeId: "bridge-1",
          base64: Buffer.from([1, 2, 3]).toString("base64"),
        });
      } else {
        await transport.stop();
      }
    }
    released.resolve();
    await Promise.all([pushing, clearing]);
    if (generations) {
      await transport.writeOutput(Buffer.from([4, 5, 6]));
      expectCommand(
        invoke,
        3,
        expect.objectContaining({ action: "pushAudio", outputGeneration: 1 }),
      );
    }
    if (!generations) {
      if (action === "clear") {
        expectCommand(invoke, 2, { action: "clearAudio", bridgeId: "bridge-1" });
      } else {
        expect(invoke.mock.calls.map(([call]) => call.params.action)).toEqual([
          "pushAudio",
          "stop",
        ]);
      }
    }
    await transport.stop();
    const invokeCountAfterStop = invoke.mock.calls.length;
    await transport.writeOutput(Buffer.from([7, 8, 9]));
    await transport.clearOutput();
    expect(invoke).toHaveBeenCalledTimes(invokeCountAfterStop);
  });
});
