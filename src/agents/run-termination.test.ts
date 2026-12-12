import { expect, it } from "vitest";
import {
  GatewayDrainingError,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../process/gateway-work-admission.js";
import { wrapToolWithAbortSignal } from "./agent-tools.abort.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { coerceToFailoverError } from "./failover-error.js";
import { FailoverError } from "./failover/error.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  createAgentRunResumableRestartAbortError,
  isAgentRunResumableRestartAbortReason,
  isErrorFromAgentRunStop,
  resolveAgentRunAbortLifecycleFields,
  resolveAgentRunErrorLifecycleFields,
  resolveCliToolTerminalReason,
} from "./run-termination.js";

const abortedSignal = (reason?: unknown) => AbortSignal.abort(reason);

function namedError(name: string, message = name) {
  return Object.assign(new Error(message), { name });
}

function hostileProperty(target: object, property: string) {
  return Object.defineProperty(target, property, {
    get() {
      throw new Error(`hostile ${property}`);
    },
  });
}

function expectLifecycle(
  error: unknown,
  expected: ReturnType<typeof resolveAgentRunErrorLifecycleFields>,
  signal?: AbortSignal,
) {
  expect(resolveAgentRunErrorLifecycleFields(error, signal)).toEqual(expected);
}

it.each([
  [undefined, abortedSignal(createAgentRunRestartAbortError()), "cancelled"],
  [namedError("AbortError"), undefined, "cancelled"],
  [namedError("AbortError"), abortedSignal(namedError("TimeoutError")), "timed_out"],
  [hostileProperty(new Error("boom"), "name"), undefined, "failed"],
] as const)("classifies CLI error and abort signal %#", (error, abortSignal, expected) => {
  expect(resolveCliToolTerminalReason({ error, abortSignal })).toBe(expected);
});

it("contains revoked abort reason proxies", () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  const signal = abortedSignal(proxy);
  revoke();

  expect(resolveAgentRunAbortLifecycleFields(signal)).toEqual({
    aborted: true,
    stopReason: "aborted",
  });
});

it("only turns live restart refusals into recovery and preserves explicit stop outcomes", () => {
  const error = new Error("runtime preparation failed", { cause: new GatewayDrainingError() });
  expectLifecycle(error, {});
  const suspension = tryBeginGatewaySuspendAdmission(() => {});
  try {
    expectLifecycle(error, {});
  } finally {
    suspension?.rollback();
  }
  markGatewayRestartDraining();
  try {
    expectLifecycle(error, { aborted: true, stopReason: "restart" });
    expectLifecycle(
      error,
      { aborted: true, stopReason: "aborted" },
      abortedSignal(createAgentRunDirectAbortError("rpc")),
    );
    expectLifecycle(
      error,
      { aborted: true, stopReason: "timeout" },
      abortedSignal(new DOMException("deadline", "TimeoutError")),
    );
    expectLifecycle(new Error("Gateway is restarting"), {});
  } finally {
    resetGatewayWorkAdmission();
  }
  expectLifecycle(error, {});
});
it("keeps a resumable shutdown abort a restart abort and every other abort unmarked", () => {
  const resumable = createAgentRunResumableRestartAbortError();
  expect(isAgentRunResumableRestartAbortReason(resumable)).toBe(true);
  expectLifecycle(undefined, { aborted: true, stopReason: "restart" }, abortedSignal(resumable));
  for (const reason of [
    createAgentRunRestartAbortError(),
    createAgentRunDirectAbortError("interrupt"),
    new GatewayDrainingError(),
  ]) {
    expect(isAgentRunResumableRestartAbortReason(reason)).toBe(false);
  }
});
it("keeps a retryable connection reset as a failure for run and tool terminals", () => {
  const failure = coerceToFailoverError(new Error("fetch failed: ECONNRESET"));
  expect(failure?.reason).toBe("timeout");

  expectLifecycle(failure, {});
  expect(resolveCliToolTerminalReason({ error: failure })).toBe("failed");
});

it("preserves an intentional TimeoutError through provider coercion", () => {
  const cause = namedError("TimeoutError", "provider request deadline elapsed");
  const failure = coerceToFailoverError(cause);

  expect(failure?.cause).toBe(cause);
  expectLifecycle(failure, { stopReason: "timeout", timeoutPhase: "provider" });
});

it.each([
  ["aborted", () => createAgentRunDirectAbortError("rpc")],
  ["restart", createAgentRunRestartAbortError],
] as const)("preserves %s cancellation before caller abort", (stopReason, createError) => {
  expectLifecycle(createError(), { aborted: true, stopReason }, new AbortController().signal);
});

it("preserves a recorded unphased timeout through a fallback summary without inferring a provider phase", () => {
  const cause = namedError("TimeoutError", "inner operation exceeded its deadline");
  const failure = new FailoverError("Attempt timed out", {
    reason: "timeout",
    timeout: {},
    cause,
  });
  const error = new Error("Fallback exhausted", { cause: failure });

  expectLifecycle(error, { stopReason: "timeout" });
  expect(resolveCliToolTerminalReason({ error })).toBe("timed_out");
});

it("matches a Stop by reason identity when a tool settles after cancellation", () => {
  const reason = createAgentRunDirectAbortError("user-stop");
  const signal = AbortSignal.abort(reason);
  const wrapped = Object.assign(new Error("The operation was aborted", { cause: reason }), {
    name: "AbortError",
  });
  expect(isErrorFromAgentRunStop(wrapped, signal)).toBe(true);
  expect(
    isErrorFromAgentRunStop(
      wrapped,
      AbortSignal.abort(createAgentRunDirectAbortError("user-stop")),
    ),
  ).toBe(false);
  expect(isErrorFromAgentRunStop(namedError("AbortError"), signal)).toBe(false);
  expect(isErrorFromAgentRunStop(new Error("tool failed", { cause: reason }), signal)).toBe(false);
  expect(
    isErrorFromAgentRunStop(
      hostileProperty(new Error("tool failed", { cause: reason }), "name"),
      signal,
    ),
  ).toBe(false);
  expect(isErrorFromAgentRunStop(reason, new AbortController().signal)).toBe(false);
  const unreadable = hostileProperty(
    createAgentRunDirectAbortError("user-stop"),
    "gatewayStopReason",
  );
  expect(isErrorFromAgentRunStop(new Error("tool failed"), AbortSignal.abort(unreadable))).toBe(
    false,
  );
  const revoked = Object.assign(createAgentRunDirectAbortError("user-stop"), {
    gatewayStopReason: "auth-revoked",
  });
  expect(isErrorFromAgentRunStop(revoked, AbortSignal.abort(revoked))).toBe(false);
});

it("contains hostile failover fields", () => {
  expectLifecycle(hostileProperty({}, "name"), {});
  expectLifecycle(hostileProperty({ name: "FailoverError" }, "reason"), {});
});

it("tells a tool call its run was cancelled by the requesting session", async () => {
  const controller = new AbortController();
  const pending = new Promise<never>(() => {});
  const tool = wrapToolWithAbortSignal(
    { name: "agents_wait", execute: () => pending } as unknown as AnyAgentTool,
    controller.signal,
  );
  const call = tool.execute("wait-1", {}, undefined, undefined);
  const reason = createAgentRunDirectAbortError("subagent-kill");
  controller.abort(reason);
  const error = await call.then(
    () => undefined,
    (rejected: unknown) => rejected,
  );
  expect(error).toMatchObject({
    name: "AbortError",
    message: "Aborted: the requesting session cancelled this subagent",
    cause: reason,
  });
  await expect(tool.execute("wait-2", {}, undefined, undefined)).rejects.toMatchObject({
    message: "Aborted: the requesting session cancelled this subagent",
  });
});
