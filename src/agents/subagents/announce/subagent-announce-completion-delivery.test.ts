import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  readOperatorToolGatewayAuthority,
  runWithOperatorToolGatewayAuthority,
} from "../../../gateway/operator-tool-gateway-authority.js";
import { createOwnedTestInstance } from "../../../plugins/plugin-instance.test-support.js";
import { PluginInvocationScope } from "../../../plugins/plugin-invocation-scope.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../../plugins/runtime.js";
import {
  getGatewayContextLifetime,
  getPluginRegistryForContext,
  withPluginRuntimeRegistryScope,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { createTestOperatorAuthority } from "../../admitted-run-context.test-support.js";
import { hasFailedSubagentNoOutputCompletion } from "../../internal-event-contract.js";
import { runAnnounceAgentCall } from "./subagent-announce-completion-delivery.js";
import { setSubagentAnnounceDeliveryDepsForTest } from "./subagent-announce-overrides.test-support.js";
import type { dispatchGatewayMethodInProcess } from "./subagent-announce.runtime.js";

afterEach(() => setSubagentAnnounceDeliveryDepsForTest());
const dispatch = vi.fn<typeof dispatchGatewayMethodInProcess>();
beforeEach(() => {
  dispatch.mockReset().mockResolvedValue({ status: "ok" });
  setSubagentAnnounceDeliveryDepsForTest({ dispatchGatewayMethodInProcess: dispatch });
});
const announce = (overrides: Partial<Parameters<typeof runAnnounceAgentCall>[0]> = {}) =>
  runAnnounceAgentCall({ agentParams: {}, isExecutionAllowed: () => true, ...overrides });

it("admits a requester continuation on the current generation after its producer releases", async () => {
  const predecessor = createOwnedTestInstance("announce-predecessor");
  const successor = createOwnedTestInstance("announce-successor");
  const shared = createOwnedTestInstance("announce-shared");
  const previousRegistry = predecessor.owner!.registry!;
  const currentRegistry = successor.owner!.registry!;
  const invocations = new PluginInvocationScope(previousRegistry, [predecessor, shared], {
    retained: true,
  });
  const oldCallback = invocations.wrap(predecessor.wrap((): string => "previous"));
  const currentCallback = successor.wrap((): string => "current");
  const sharedCallback = shared.wrap(() => "shared");
  const callbacks = new Map([
    [previousRegistry, oldCallback],
    [currentRegistry, currentCallback],
  ]);
  const original = captureActivePluginRegistrySnapshot();
  const entered = createDeferredCore();
  const resume = createDeferredCore();
  const input = reserveSessionControllerSource("agent:main:generation-continuation", {
    target: captureSessionTarget({
      storeScope: "/synthetic/generation-continuation",
      sessionKey: "agent:main:generation-continuation",
      incarnation: "generation-continuation-session",
    }),
    reservationId: "subagent-settle:generation-continuation",
    policy: { mode: "followup" },
    continuationCaller: {
      run: (run) => withPluginRuntimeRegistryScope(previousRegistry, run),
    },
  });
  dispatch.mockImplementation(async () => {
    expect(sharedCallback()).toBe("shared");
    const registry = getPluginRegistryForContext();
    const callback = registry && callbacks.get(registry);
    expect(callback?.()).toBe("current");
    return { status: "ok" };
  });
  let delivery: Promise<unknown> | undefined;
  try {
    setActivePluginRegistry(currentRegistry);
    delivery = invocations.run(() =>
      announce({
        controllerInput: input,
        onBeforeDispatch: async () => {
          entered.resolve();
          await resume.promise;
          expect(sharedCallback()).toBe("shared");
        },
      }),
    );
    await entered.promise;
    invocations.release();
    expect(() => oldCallback()).toThrow("Plugin announce-predecessor consumer is closed");
    resume.resolve();
    await expect(delivery).resolves.toEqual({ status: "ok" });
    expect(dispatch).toHaveBeenCalledOnce();
  } finally {
    invocations.release();
    resume.resolve();
    await Promise.allSettled([delivery]);
    retireSessionControllerInput(input);
    await input.settlement.promise;
    restoreActivePluginRegistrySnapshot(original);
  }
});

it.each(["caller", "Gateway"] as const)(
  "does not dispatch a private handoff after its %s has already cancelled",
  async (source) => {
    const resolveGatewayContext = () => undefined;
    const caller =
      source === "caller"
        ? new AbortController()
        : getGatewayContextLifetime(resolveGatewayContext);
    const cancellation =
      source === "caller" ? { signal: caller.signal } : { resolveGatewayContext };
    caller.abort(new Error("requester stopped"));
    await expect(announce({ privateCompletion: true, ...cancellation })).rejects.toThrow(
      "requester stopped",
    );
    expect(dispatch).not.toHaveBeenCalled();
  },
);

it.each(["caller", "Gateway"] as const)(
  "keeps %s cancellation attached after requester execution starts",
  async (source) => {
    const resolveGatewayContext = () => undefined;
    const caller =
      source === "caller"
        ? new AbortController()
        : getGatewayContextLifetime(resolveGatewayContext);
    const cancellation =
      source === "caller" ? { signal: caller.signal } : { resolveGatewayContext };
    const started = vi.fn();
    dispatch.mockImplementation(async (_method, _params, options) => {
      options?.onAccepted?.({});
      options?.onExecutionStarted?.();
      return await new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason as Error), {
          once: true,
        });
      });
    });
    const delivery = announce({ ...cancellation, onExecutionStarted: started });
    expect(started).toHaveBeenCalledOnce();
    caller.abort(new Error("requester stopped"));
    await expect(delivery).rejects.toThrow("requester stopped");
  },
);

it.each([
  ["current", true],
  ["stale", false],
] as const)(
  "revalidates a %s continuation caller immediately before dispatch",
  async (_name, current) => {
    const route = Object.freeze({ channel: "discord", to: "channel:continuation" });
    const ambientAuthority = createTestOperatorAuthority({
      profileId: "previous-requester",
      scopes: ["operator.read"],
    });
    const input = reserveSessionControllerSource("agent:main:continuation", {
      target: captureSessionTarget({
        storeScope: "/synthetic/continuation-caller",
        sessionKey: "agent:main:continuation",
        incarnation: "continuation-session",
      }),
      reservationId: `subagent-settle:continuation:${current}`,
      policy: { mode: "followup" },
      continuationCaller: Object.freeze({
        deliveryRoute: route,
        run: async <T>(run: () => Promise<T>) => {
          if (!current) {
            throw new Error("continuation owner retired");
          }
          return run();
        },
      }),
    });
    dispatch.mockImplementation(async () => {
      expect(readOperatorToolGatewayAuthority()?.operatorRunAuthority).toBeUndefined();
      return { status: "ok" };
    });
    try {
      const delivery = runWithOperatorToolGatewayAuthority(
        {
          operatorRunAuthority: ambientAuthority,
          scopes: ambientAuthority.scopes,
          signal: new AbortController().signal,
        },
        () => announce({ controllerInput: input }),
      );
      if (current) {
        await expect(delivery).resolves.toEqual({ status: "ok" });
      } else {
        await expect(delivery).rejects.toThrow("continuation owner retired");
        expect(dispatch).not.toHaveBeenCalled();
      }
      expect(input.continuationCaller?.deliveryRoute).toBe(route);
    } finally {
      retireSessionControllerInput(input);
      await input.settlement.promise;
    }
  },
);

it.each(["commit", "failure", "revocation"] as const)(
  "waits for the dispatch receipt and preserves %s before Gateway effects",
  async (outcome) => {
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const failed = new Error("dispatch receipt unavailable");
    let current = true;
    try {
      const delivery = announce({
        isExecutionAllowed: () => current,
        onBeforeDispatch: async () => {
          entered.resolve();
          await release.promise;
          if (outcome === "failure") {
            throw failed;
          }
        },
      });
      await entered.promise;
      expect(dispatch).not.toHaveBeenCalled();
      current = outcome !== "revocation";
      release.resolve();
      if (outcome === "commit") {
        await expect(delivery).resolves.toEqual({ status: "ok" });
      } else if (outcome === "failure") {
        await expect(delivery).rejects.toBe(failed);
      } else {
        await expect(delivery).rejects.toThrow("subagent source lifecycle changed");
      }
      expect(dispatch).toHaveBeenCalledTimes(outcome === "commit" ? 1 : 0);
    } finally {
      release.resolve();
    }
  },
);

it.each([
  ["absent", { noVisibleResult: true }, true],
  ["reworded", { noVisibleResult: true, result: "(nothing to report)" }, true],
  ["visible placeholder", {}, false],
  ["success", { noVisibleResult: true, status: "ok" }, false],
  ["other source", { noVisibleResult: true, source: "image_generation" }, false],
] as const)("classifies %s completion from the recorded fact", (_label, overrides, expected) => {
  const event = {
    type: "task_completion",
    source: "subagent",
    status: "error",
    result: "(no output)",
    ...overrides,
  } as const;
  expect(hasFailedSubagentNoOutputCompletion([event])).toBe(expected);
});

it.each([
  { disposition: "still-running", failed: false },
  { disposition: "exited", failed: true },
  { disposition: "killed", failed: true },
  { disposition: undefined, failed: true },
] as const)(
  "classifies a no-output timeout with $disposition disposition",
  ({ disposition, failed }) => {
    // A wait expiry reports the waiter, not the child, so it is not evidence
    // that the child failed to produce output.
    const event = {
      type: "task_completion",
      source: "subagent",
      status: "timeout",
      result: "(no output)",
      noVisibleResult: true,
      disposition,
    } as const;
    expect(hasFailedSubagentNoOutputCompletion([event])).toBe(failed);
  },
);

it("reports nothing for an absent or empty event list", () => {
  expect(hasFailedSubagentNoOutputCompletion(undefined)).toBe(false);
  expect(hasFailedSubagentNoOutputCompletion([])).toBe(false);
});

it.each(["deadline", "admission", "execution"] as const)(
  "publishes a materialized %s abort reason with unchanged failure identity",
  async (trigger) => {
    vi.useFakeTimers();
    const prepareStackTrace = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
    const formatted = new Set<Error>();
    Error.prepareStackTrace = (error) => {
      formatted.add(error);
      return `${error.name}: ${error.message}`;
    };
    let current = true;
    let signal: AbortSignal | undefined;
    let formattedAtAbort = false;
    dispatch.mockImplementation(async (_method, _params, options) => {
      signal = options?.signal;
      signal?.addEventListener("abort", () => {
        formattedAtAbort = formatted.has(signal?.reason);
      });
      if (trigger === "deadline") {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal?.reason as Error), { once: true });
        });
      }
      current = false;
      if (trigger === "admission") {
        options?.sessionMutationCommitGuard?.();
      } else {
        options?.onExecutionStarted?.();
      }
      return undefined;
    });
    try {
      const result = announce({
        timeoutMs: 10,
        isExecutionAllowed: () => current,
        isSourceSessionAdmissionAllowed: () => current,
      }).catch((error: unknown) => error);
      if (trigger === "deadline") {
        await vi.advanceTimersByTimeAsync(10);
      }
      const failure = await result;
      expect(formattedAtAbort).toBe(true);
      expect(signal?.aborted).toBe(true);
      expect(failure).toBe(signal?.reason);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe(
        trigger === "deadline"
          ? "gateway request timeout for agent"
          : "subagent source lifecycle changed before completion delivery",
      );
    } finally {
      if (prepareStackTrace) {
        Object.defineProperty(Error, "prepareStackTrace", prepareStackTrace);
      } else {
        Reflect.deleteProperty(Error, "prepareStackTrace");
      }
      vi.useRealTimers();
    }
  },
);
