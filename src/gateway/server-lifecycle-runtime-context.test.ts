import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { GatewayLifecycleRuntime } from "./server-instance-runtime.types.js";
import { bindGatewayLifecycleRequest } from "./server-lifecycle-runtime-context.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

it.each(["before", "during"] as const)(
  "keeps a wait observation retryable when its Gateway retires %s dispatch",
  async (when) => {
    const runtime: GatewayLifecycleRuntime = {
      dispatchSessionMethod: vi.fn(),
      dispatchAgent: vi.fn(),
      waitForAgent: vi.fn(),
      sendNotice: vi.fn(),
    };
    let context: GatewayRequestContext | undefined = {
      lifecycleRuntime: runtime,
    } as GatewayRequestContext;
    const wait = createDeferred();
    vi.mocked(runtime.waitForAgent).mockReturnValue(wait.promise);
    const call = bindGatewayLifecycleRequest(() => context);
    if (when === "before") {
      context = undefined;
    }
    const result = call({ method: "agent.wait", params: { runId: "child", timeoutMs: 100 } });
    const rejected = expect(result).rejects.toMatchObject({
      code: "UNAVAILABLE",
      retryable: true,
    });
    if (when === "during") {
      expect(runtime.waitForAgent).toHaveBeenCalledOnce();
      context = undefined;
      wait.resolve();
    }
    await rejected;
  },
);

it.each(["current", "refused", "after dispatch", "aborted"] as const)(
  "reports the hosted dispatch boundary for %s work",
  async (phase) => {
    const failure = new Error("synthetic dispatch refusal");
    const prepared = createDeferred();
    const controller = new AbortController();
    let current = true;
    const onDispatch = vi.fn();
    const runtime: GatewayLifecycleRuntime = {
      dispatchSessionMethod: vi.fn(),
      dispatchAgent: vi.fn(),
      waitForAgent: vi.fn(),
      sendNotice: vi.fn(),
    };
    const dispatch = vi.mocked(runtime.dispatchSessionMethod);
    dispatch.mockImplementation(async () => {
      if (phase === "after dispatch") {
        current = false;
      }
      return {};
    });
    const context = { lifecycleRuntime: runtime } as GatewayRequestContext;
    const call = bindGatewayLifecycleRequest(() => context);
    const running = call({
      method: "sessions.delete",
      params: {},
      signal: controller.signal,
      prepareDispatchCurrent: () => prepared.promise,
      assertDispatchCurrent: () => {
        if (!current) {
          throw failure;
        }
      },
      onDispatch,
    });
    void running.catch(() => {});
    expect(dispatch).not.toHaveBeenCalled();
    expect(onDispatch).not.toHaveBeenCalled();
    if (phase === "refused") {
      current = false;
    }
    if (phase === "aborted") {
      controller.abort();
    }
    prepared.resolve();
    if (phase === "current") {
      await expect(running).resolves.toEqual({});
    } else if (phase === "aborted") {
      await expect(running).rejects.toMatchObject({ name: "AbortError" });
    } else {
      await expect(running).rejects.toBe(failure);
    }
    expect(dispatch).toHaveBeenCalledTimes(phase === "refused" || phase === "aborted" ? 0 : 1);
    expect(onDispatch).toHaveBeenCalledTimes(phase === "refused" || phase === "aborted" ? 0 : 1);
  },
);
