import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionEntryChangedDuringReadError } from "../../../config/sessions/session-entry-read-errors.js";
import {
  registryRuntimeMock,
  wakeParams,
} from "./subagent-announce.requester-settle-fixture.test-support.js";
import {
  completeBatchSpy,
  deliverSpy,
  makeSettledChild,
  requesterSettleKey,
} from "./subagent-announce.requester-settle-wake.test-support.js";

const retireUnusedInput = vi.hoisted(() => vi.fn(async (_item: { id: string }) => true));

// mock-isolation: the saved requester input lives in a session store these fixtures never open.
vi.mock("../../../sessions/owed.js", () => ({
  isUnusedInput: vi.fn(async () => true),
  retireUnusedInput,
}));

const { maybeWakeRequesterAfterAllChildrenSettled } =
  await import("./subagent-announce.requester-settle-wake.js");

const batchKey = requesterSettleKey("run-a,run-b");

function gatewayFailure(cause: Error, providerStarted?: boolean) {
  return new Error(cause.message, {
    cause: Object.assign(cause, providerStarted === undefined ? {} : { providerStarted }),
  });
}

function failDelivery(error: Error) {
  deliverSpy.mockImplementationOnce(async (params) => {
    if (
      typeof params.onBeforeDispatch !== "function" ||
      typeof params.onDeliveryError !== "function"
    ) {
      throw new Error("expected completion dispatch callbacks");
    }
    await params.onBeforeDispatch();
    params.onDeliveryError(error);
    return { delivered: false, path: "direct", error: error.message };
  });
}

function setChildren(overrides: Parameters<typeof makeSettledChild>[0] = {}) {
  const children = ["run-a", "run-b"].map((runId) => makeSettledChild({ ...overrides, runId }));
  registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue(children);
  return children;
}

describe("requester wake after a session read conflict", () => {
  beforeEach(() => {
    retireUnusedInput.mockReset().mockResolvedValue(true);
  });

  it("sends the same results again under a new run when the first run never started", async () => {
    const children = setChildren();
    const onRetryPending = vi.fn();
    failDelivery(gatewayFailure(new SessionEntryChangedDuringReadError(), false));

    const before = Date.now();
    await expect(
      maybeWakeRequesterAfterAllChildrenSettled(wakeParams({ onRetryPending })),
    ).resolves.toBe(false);

    expect(completeBatchSpy).not.toHaveBeenCalled();
    expect(retireUnusedInput).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: `${batchKey}:user` }),
    );
    const wake = children[1]!.requesterSettleWake!;
    expect(wake).toMatchObject({
      status: "pending",
      attemptCount: 1,
      batchRunIds: ["run-a", "run-b"],
    });
    expect(wake.privateInput).toBeUndefined();
    expect(wake.nextAttemptAt).toBeGreaterThan(before);
    expect(onRetryPending).toHaveBeenCalledExactlyOnceWith(wake.nextAttemptAt);

    await expect(maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).resolves.toBe(true);

    const [first, second] = deliverSpy.mock.calls.map(([params]) => params);
    expect(first!.directIdempotencyKey).toBe(batchKey);
    expect(second!.directIdempotencyKey).toBe(`${batchKey}:retry-1`);
    expect(second!.triggerMessage).toBe(first!.triggerMessage);
    expect(completeBatchSpy).toHaveBeenCalledExactlyOnceWith(["run-a", "run-b"], undefined, {
      delivered: true,
      path: "direct",
    });
  });

  it("closes the batch after the third conflict", async () => {
    setChildren();
    const onRetryPending = vi.fn();
    for (let attempt = 0; attempt < 3; attempt++) {
      failDelivery(gatewayFailure(new SessionEntryChangedDuringReadError(), false));
      await maybeWakeRequesterAfterAllChildrenSettled(wakeParams({ onRetryPending }));
    }

    expect(deliverSpy.mock.calls.map(([params]) => params.directIdempotencyKey)).toEqual([
      batchKey,
      `${batchKey}:retry-1`,
      `${batchKey}:retry-2`,
    ]);
    expect(onRetryPending).toHaveBeenCalledTimes(2);
    expect(completeBatchSpy).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "another error", error: gatewayFailure(new Error("model failed"), false) },
    {
      name: "a run that may have started",
      error: gatewayFailure(new SessionEntryChangedDuringReadError()),
    },
    {
      name: "an input the requester already read",
      error: gatewayFailure(new SessionEntryChangedDuringReadError(), false),
      inputUsed: true,
    },
    {
      name: "a parent-only result",
      error: gatewayFailure(new SessionEntryChangedDuringReadError(), false),
      child: { completionTarget: "parent" as const },
    },
  ])("closes the batch without a retry for $name", async ({ error, inputUsed, child }) => {
    setChildren(child);
    retireUnusedInput.mockResolvedValue(!inputUsed);
    const onRetryPending = vi.fn();
    failDelivery(error);

    await expect(
      maybeWakeRequesterAfterAllChildrenSettled(wakeParams({ onRetryPending })),
    ).resolves.toBe(false);

    expect(deliverSpy).toHaveBeenCalledOnce();
    expect(onRetryPending).not.toHaveBeenCalled();
    expect(completeBatchSpy).toHaveBeenCalledOnce();
  });
});
