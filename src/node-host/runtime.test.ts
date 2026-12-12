import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { SkillBinTrustEntry } from "../infra/exec-approvals.js";
import {
  NODE_AGENT_CLI_CLAUDE_RUN_COMMAND,
  NODE_WORKER_BUNDLE_INSTALL_COMMAND,
  NODE_WORKER_WORKSPACE_PREPARE_COMMAND,
} from "../infra/node-commands.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../shared/node-desktop-stream.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import type { SkillBinsProvider } from "./runtime-skill-bins.js";
import {
  createNodeHostClient,
  frame,
  holdInvoke,
  mocks,
  startRuntime,
} from "./runtime.test-support.js";

const pluginNodeHost = await import("./plugin-node-host.js");

type SkillBinsResponse = { bins: string[] };
it.each([NODE_WORKER_BUNDLE_INSTALL_COMMAND, NODE_WORKER_WORKSPACE_PREPARE_COMMAND])(
  "settles %s before reconnecting for a changed command manifest",
  async (command) => {
    let availabilityChanged: (() => void) | undefined;
    const watcher = vi.mocked(pluginNodeHost.watchRegisteredNodeHostCommandAvailability);
    watcher.mockImplementationOnce((_context, changed) => {
      availabilityChanged = changed;
      return async () => {};
    });
    const held = holdInvoke();
    const onManifestChanged = vi.fn();
    const runtime = await startRuntime(undefined, { onManifestChanged });
    const pending = runtime.invoke({ ...frame, command });
    await held.entered;
    const listing = vi.mocked(pluginNodeHost.listRegisteredNodeHostCapsAndCommands);
    const originalListing = expectDefined(
      listing.getMockImplementation(),
      "plugin manifest fixture",
    );
    listing.mockReturnValue({ caps: [], commands: [], nodePluginTools: [] });
    try {
      availabilityChanged?.();
      expect(onManifestChanged).not.toHaveBeenCalled();
      held.release();
      await pending;
      expect(onManifestChanged).toHaveBeenCalledOnce();
    } finally {
      held.release();
      await pending;
      listing.mockImplementation(originalListing);
      await runtime.close();
    }
  },
);
describe("node-host skill-bin cache", () => {
  const requests: Array<ReturnType<typeof createDeferred<SkillBinsResponse>>> = [];
  const observed = new Map<string, SkillBinTrustEntry[]>();
  const invokes: Promise<void>[] = [];
  const name = path.basename(process.execPath);
  const response = { bins: [name] };
  const expected = [{ name, resolvedPath: fs.realpathSync(process.execPath) }];
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;
  let environment: ReturnType<typeof captureEnv>;
  const invoke = (id: string) => {
    const pending = expectDefined(runtime, "started runtime").invoke({
      ...frame,
      id,
      command: "system.run",
    });
    invokes.push(pending);
    return pending;
  };

  beforeEach(async () => {
    requests.length = 0;
    invokes.length = 0;
    observed.clear();
    runtime = undefined;
    environment = captureEnv(["PATH"]);
    setTestEnvValue("PATH", path.dirname(process.execPath));
    runtime = await startRuntime(
      createNodeHostClient(() => {
        const request = createDeferred<SkillBinsResponse>();
        requests.push(request);
        return request.promise;
      }),
    );
    mocks.handleInvoke.mockImplementation(async (...args: unknown[]) => {
      const request = args[0] as typeof frame;
      const provider = args[2] as SkillBinsProvider;
      observed.set(request.id, await provider.current());
    });
  });
  afterEach(async () => {
    try {
      await runtime?.cancelAll();
      for (const request of requests) {
        request.resolve({ bins: [] });
      }
      await Promise.allSettled(invokes);
      await runtime?.close();
    } finally {
      mocks.handleInvoke.mockReset();
      environment.restore();
    }
  });
  it("shares a failed cold refresh and permits retry", async () => {
    const requestCount = requests.length + 1;
    const first = invoke("first");
    const second = invoke("second");
    await vi.waitFor(() => expect(requests).toHaveLength(requestCount));
    expectDefined(requests[requestCount - 1], "failed skill refresh").reject(
      new Error("Gateway unavailable"),
    );
    await Promise.all([first, second]);
    for (const id of ["first", "second"]) {
      expect(observed.get(id)).toEqual([]);
    }
    const retry = invoke("retry");
    const joined = invoke("joined-retry");
    await vi.waitFor(() => expect(requests).toHaveLength(requestCount + 1));
    expectDefined(requests[requestCount], "retried skill refresh").resolve(response);
    await Promise.all([retry, joined]);
    await invoke("warm");
    for (const id of ["retry", "joined-retry", "warm"]) {
      expect(observed.get(id)).toEqual(expected);
    }
    expect(requests).toHaveLength(requestCount + 1);
  });

  it("keeps pending old-connection results out of the replacement cache", async () => {
    const old = invoke("old");
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await expectDefined(runtime, "started runtime").cancelAll();
    const replacement = invoke("replacement");
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expectDefined(requests[0], "retired connection refresh").resolve(response);
    await old;
    expect(observed.has("replacement")).toBe(false);
    expectDefined(requests[1], "replacement connection refresh").resolve({ bins: [] });
    await replacement;
    await invoke("replacement-warm");
    expect(observed.get("replacement")).toEqual([]);
    expect(observed.get("replacement-warm")).toEqual([]);
    expect(requests).toHaveLength(2);
  });
});

describe("node-host invocation cancellation", () => {
  it("does not admit a queued invocation after its connection is retired", async () => {
    const runtime = await startRuntime();
    const pending = runtime.invoke({ ...frame, command: "system.run" });
    await runtime.cancelAll();
    await pending;
    expect(mocks.handleInvoke).not.toHaveBeenCalled();
    await runtime.close();
  });

  it("does not launch an invocation cancelled while disconnect cleanup is pending", async () => {
    const retiring = createDeferred();
    const entered = createDeferred();
    mocks.retireIdleWorkers.mockImplementationOnce(async () => {
      entered.resolve();
      await retiring.promise;
    });
    const runtime = await startRuntime();
    try {
      const disconnecting = runtime.cancelAll();
      await entered.promise;
      const pending = runtime.invoke({ ...frame, command: "system.run" });
      await setImmediate();
      runtime.cancel(frame.id);
      retiring.resolve();
      await disconnecting;
      await pending;

      expect(mocks.handleInvoke).not.toHaveBeenCalled();
      await runtime.invoke({ ...frame, id: "after-cancel", command: "system.run" });
      expect(mocks.handleInvoke).toHaveBeenCalledOnce();
    } finally {
      retiring.resolve();
      await runtime.close();
    }
  });

  it("cancels a superseded invocation without orphaning its replacement", async () => {
    const first = holdInvoke();
    const second = holdInvoke();
    const runtime = await startRuntime();
    const firstInvoke = runtime.invoke({ ...frame, command: "system.run" });
    await vi.waitFor(() => expect(first.signal).toBeDefined());

    const secondInvoke = runtime.invoke({ ...frame, command: "system.run" });
    await vi.waitFor(() => expect(second.signal).toBeDefined());

    expect(first.signal?.aborted).toBe(true);
    expect(second.signal?.aborted).toBe(false);
    expect(second.io).toBeUndefined();

    first.release();
    await firstInvoke;
    expect(second.signal?.aborted).toBe(false);
    runtime.cancel(frame.id);

    expect(second.signal?.aborted).toBe(true);
    second.release();
    await secondInvoke;
    await runtime.close();
  });

  it.each(["supervisor", "MCP", "plugin"] as const)(
    "retains %s retirement failure with its retry policy",
    async (owner) => {
      const failure = new Error(`${owner} close failed`);
      const retiring = createDeferred();
      const entered = createDeferred();
      const close = {
        supervisor: mocks.closeWorkerSupervisor,
        MCP: mocks.closeMcp,
        plugin: mocks.disconnectPlugins,
      }[owner];
      close.mockImplementationOnce(async () => {
        entered.resolve();
        await retiring.promise;
        return undefined;
      });
      const runtime = await startRuntime();
      const closing = runtime.close();
      const observed = expect(closing).rejects.toBe(failure);
      try {
        await entered.promise;
        expect(runtime.close()).toBe(closing);
        retiring.reject(failure);
        await observed;
        expect(mocks.closeWorkerSupervisor).toHaveBeenCalledOnce();
        expect(mocks.closeMcp).toHaveBeenCalledOnce();
        if (owner === "MCP") {
          await expect(runtime.close()).rejects.toBe(failure);
        } else {
          await expect(runtime.close()).resolves.toBeUndefined();
        }
        expect(mocks.closeWorkerSupervisor).toHaveBeenCalledTimes(owner === "supervisor" ? 2 : 1);
        expect(mocks.disconnectPlugins).toHaveBeenCalledTimes(owner === "plugin" ? 2 : 1);
        expect(mocks.closeMcp).toHaveBeenCalledOnce();
      } finally {
        retiring.resolve();
        await Promise.allSettled([closing, observed]);
      }
    },
  );

  it.each(["close", "cancelAll"] as const)(
    "joins cleanup when %s synchronously reenters close",
    async (transition) => {
      const held = holdInvoke();
      const cleanups: Array<ReturnType<typeof createDeferred<void>>> = [];
      const entered = createDeferred();
      let tearingDown = false;
      mocks.disconnectPlugins.mockImplementation(async () => {
        if (tearingDown) {
          return;
        }
        const cleanup = createDeferred();
        cleanups.push(cleanup);
        entered.resolve();
        await cleanup.promise;
      });
      const runtime = await startRuntime();
      const invoking = runtime.invoke({ ...frame, command: "system.run" });
      let closing: Promise<void> | undefined;
      let observed: Promise<void> | undefined;
      let retiring: Promise<void> | undefined;
      let closed = false;
      try {
        await vi.waitFor(() => expect(held.signal).toBeDefined());
        held.signal?.addEventListener(
          "abort",
          () => {
            closing = runtime.close();
            observed = closing.then(() => {
              closed = true;
            });
          },
          { once: true },
        );
        retiring = runtime[transition]();
        expect(held.signal?.aborted).toBe(true);
        if (transition === "close") {
          expect(closing).toBe(retiring);
        }
        await entered.promise;
        await setImmediate();
        expect(closed).toBe(false);
        for (const cleanup of cleanups) {
          cleanup.resolve();
          await setImmediate();
          if (cleanups.at(-1) !== cleanup) {
            expect(closed).toBe(false);
          }
        }
        // Disconnect notification is not the accepted invocation's settlement.
        expect(closed).toBe(false);
        held.release();
        await invoking;
        await retiring;
        await closing;
        expect(mocks.disconnectPlugins).toHaveBeenCalledTimes(transition === "close" ? 1 : 2);
        expect(mocks.closeWorkerSupervisor).toHaveBeenCalledOnce();
        expect(mocks.closeMcp).toHaveBeenCalledOnce();
      } finally {
        tearingDown = true;
        for (const cleanup of cleanups) {
          cleanup.resolve();
        }
        held.release();
        await Promise.allSettled([invoking, closing, observed, retiring]);
      }
    },
  );

  it("keeps invoke admission closed after failed idle-worker cleanup until reconnect", async () => {
    const failure = new Error("disconnect cleanup failed");
    mocks.retireIdleWorkers.mockRejectedValueOnce(failure);
    const request = vi.fn(async () => ({}));
    const runtime = await startRuntime(createNodeHostClient(request));
    try {
      const disconnecting = runtime.cancelAll().catch((error: unknown) => error);
      await runtime.invoke(frame);
      expect(await disconnecting).toBe(failure);
      expect(mocks.handleInvoke).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledWith(
        "node.invoke.result",
        expect.objectContaining({
          id: frame.id,
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: "Node disconnect cleanup failed. Reconnect the node to retry cleanup.",
          },
        }),
      );
      await runtime.cancelAll();
      await runtime.invoke({ ...frame, id: "after-reconnect" });
      expect(mocks.handleInvoke).toHaveBeenCalledOnce();
      expect(mocks.disconnectPlugins).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.close();
    }
  });

  it("aborts MCP startup before waiting while supervisor retirement runs independently", async () => {
    let startupSignal: AbortSignal | undefined;
    const startup = createDeferred<Awaited<ReturnType<typeof mocks.startMcp>>>();
    mocks.startMcp.mockImplementationOnce(async (_servers, deps) => {
      startupSignal = deps?.signal;
      return await startup.promise;
    });
    const runtime = await startRuntime();

    const closing = runtime.close();
    expect(startupSignal?.aborted).toBe(true);
    await vi.waitFor(() => expect(mocks.closeWorkerSupervisor).toHaveBeenCalledOnce());
    startup.resolve({
      descriptors: [],
      callMcpTool: vi.fn(),
      close: mocks.closeMcp,
    });

    await closing;
    expect(mocks.closeMcp).toHaveBeenCalledOnce();
  });
});

describe("node-host desktop manifest", () => {
  it("emits desktop statuses without control-channel heartbeats", async () => {
    const runtime = await startRuntime();
    await runtime.invoke({ ...frame, command: NODE_DESKTOP_STREAM_COMMAND });

    expect(mocks.progressStartHeartbeats).not.toHaveBeenCalled();
    const lastCall = mocks.handleInvoke.mock.calls.at(-1) as unknown[] | undefined;
    const invokeRuntime = lastCall?.[4] as
      | { emitProgress?: (text: string) => Promise<void> }
      | undefined;
    await invokeRuntime?.emitProgress?.("attached\n");
    expect(mocks.progressWrite).toHaveBeenCalledWith("attached\n");
    await runtime.close();
  });
});

async function withFramedInvoke(
  run: (
    runtime: Awaited<ReturnType<typeof startRuntime>>,
    held: ReturnType<typeof holdInvoke>,
  ) => Promise<void>,
  request: Parameters<Awaited<ReturnType<typeof startRuntime>>["invoke"]>[0] = frame,
) {
  const held = holdInvoke();
  const runtime = await startRuntime();
  const invoking = runtime.invoke(request);
  try {
    await vi.waitFor(() =>
      expect(
        request.command === NODE_AGENT_CLI_CLAUDE_RUN_COMMAND ? held.signal : held.io,
      ).toBeDefined(),
    );
    await run(runtime, held);
  } finally {
    held.release();
    await invoking;
    await runtime.close();
  }
}

describe("node-host invoke input dispatch", () => {
  it.each([
    ["true", '{"skillRuntime":true}', true],
    ["absent", "{}", false],
    ["false", '{"skillRuntime":false}', false],
    ["string", '{"skillRuntime":"true"}', false],
    ["malformed", '{"skillRuntime":true', false],
    ["nonobject", '[{"skillRuntime":true}]', false],
    ["JSON whitespace", ' \t\r\n{"skillRuntime":true}', true],
    ["escaped key", '{"skill\\u0052untime":true}', true],
    ["oversize", `${" ".repeat(2 * 1024 * 1024)}{"skillRuntime":true}`, false],
  ] as const)("selects Claude skill frames for %s", async (_name, paramsJSON, framed) => {
    await withFramedInvoke(
      async (runtime, held) => {
        const received: Uint8Array[] = [];
        held.io?.frames?.onMessage((message) => {
          received.push(message);
        });
        if (framed) {
          await vi.waitFor(() =>
            expect(mocks.progressWrite).toHaveBeenCalledWith('{"v":1,"kind":"ready"}'),
          );
        }
        runtime.handleInput(
          frame.id,
          0,
          '{"v":1,"kind":"data","message":0,"index":0,"last":true,"data":"AP8R"}',
        );
        expect(received).toEqual(framed ? [Uint8Array.of(0, 255, 17)] : []);
      },
      { ...frame, command: NODE_AGENT_CLI_CLAUDE_RUN_COMMAND, paramsJSON },
    );
  });

  it("registers framed readiness before exchanging binary messages", async () => {
    await withFramedInvoke(async (runtime, held) => {
      expect(mocks.progressWrite).not.toHaveBeenCalled();

      const received = vi.fn();
      const unsubscribe = held.io?.frames?.onMessage(received);

      await vi.waitFor(() =>
        expect(mocks.progressWrite).toHaveBeenCalledWith(JSON.stringify({ v: 1, kind: "ready" })),
      );
      await held.io?.frames?.send(Uint8Array.from([0, 255]));
      runtime.handleInput(frame.id, 0, mocks.progressWrite.mock.calls[1]![0]);
      expect(received).toHaveBeenCalledExactlyOnceWith(Uint8Array.from([0, 255]));
      expect(unsubscribe).toEqual(expect.any(Function));
      unsubscribe?.();
    });
  });

  it("aborts the invocation when its framed plugin message listener fails", async () => {
    await withFramedInvoke(async (runtime, held) => {
      held.io?.frames?.onMessage(() => {
        throw new Error("plugin message rejected");
      });
      await vi.waitFor(() => expect(mocks.progressWrite).toHaveBeenCalledOnce());

      expect(() =>
        runtime.handleInput(
          frame.id,
          0,
          JSON.stringify({
            v: 1,
            kind: "data",
            message: 0,
            index: 0,
            last: true,
            data: "eA==",
          }),
        ),
      ).not.toThrow();
      expect(held.io?.signal.aborted).toBe(true);
      expect(held.io?.signal.reason).toEqual(
        expect.objectContaining({ message: "plugin message rejected" }),
      );
      await expect(held.io?.frames?.send(Uint8Array.from([1]))).rejects.toThrow(/closed/i);
    });
  });

  it("delivers buffered and live input in sequence without replaying duplicates", async () => {
    await withFramedInvoke(async (runtime, held) => {
      runtime.handleInput("unknown", 0, "unknown");
      runtime.handleInput(frame.id, 0, "first");
      runtime.handleInput(frame.id, 1, "second");
      const input = vi.fn();
      held.io?.onInput(input);
      expect(input.mock.calls).toEqual([["first"], ["second"]]);
      runtime.handleInput(frame.id, 1, "duplicate");
      runtime.handleInput(frame.id, 3, "gap");
      runtime.handleInput(frame.id, 4, "next");
      expect(input.mock.calls).toEqual([["first"], ["second"], ["gap"], ["next"]]);
    });
  });

  it("aborts without delivering partial input when the pre-spawn buffer overflows", async () => {
    await withFramedInvoke(async (runtime, held) => {
      const chunk = "x".repeat(16 * 1024 - 1);

      for (let seq = 0; seq < 5; seq += 1) {
        runtime.handleInput(frame.id, seq, `${seq}${chunk}`);
      }
      expect(held.io?.signal.aborted).toBe(true);
      const input = vi.fn();
      held.io?.onInput(input);
      expect(input).not.toHaveBeenCalled();
      runtime.handleInput(frame.id, 5, "continued");
      expect(input).not.toHaveBeenCalled();
    });
  });
});
