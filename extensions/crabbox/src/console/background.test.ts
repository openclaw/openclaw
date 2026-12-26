import type {
  PluginServiceSchedulerV1,
  PluginServiceSessionWorkV1,
} from "openclaw/plugin-sdk/plugin-entry";
import { expect, it, vi } from "vitest";
import { makeConsole, type Execution } from "./runtime.js";
import { consoleSettings } from "./settings.js";

const actor: Execution = {
  agentId: "demo",
  sessionKey: "agent:demo:main",
  sessionId: "current",
  toolCallId: "one",
  toolName: "crabbox_fleet",
  assertCurrent: () => {},
};
const activity = { ...actor, toolName: "crabbox_activity", toolCallId: "two" };

function harness(admittedSessionId = "current") {
  const controller = new AbortController();
  const pending = new Map<string, () => void | Promise<unknown>>();
  const scheduler: PluginServiceSchedulerV1 = {
    version: 1,
    signal: controller.signal,
    now: Date.now,
    scope: () => scheduler,
    beginClose: () => controller.abort(),
    stop: async () => {
      controller.abort();
    },
    schedule(params) {
      pending.set(params.id, params.run);
      return {
        cancel: () => {
          pending.delete(params.id);
        },
        stop: async () => {
          pending.delete(params.id);
        },
      };
    },
  };
  const target = { agentId: "demo", sessionKey: "agent:demo:main", sessionId: admittedSessionId };
  const current = {
    signal: controller.signal,
    target,
    assertCurrent() {
      controller.signal.throwIfAborted();
    },
  };
  const work: PluginServiceSessionWorkV1 = {
    version: 1,
    admit: async () => ({ recoverable: true, target }),
    withCurrent: (_, fn) => fn(current),
    run: async (_, fn) => ({ status: "completed", value: await fn(current) }),
  };
  const run = vi.fn(async () => ({
    ok: true,
    state: "succeeded" as const,
    code: 0,
    durationMs: 1,
    droppedBytes: 0,
    stdout: "ready",
    stderr: "",
  }));
  const service = makeConsole(consoleSettings({}), { scheduler, work, run });
  async function start() {
    const receipt = await service.execute(actor, { action: "version", background: true });
    if (!("operationId" in receipt) || !receipt.operationId) {
      throw new Error("Missing operation handle");
    }
    const id = receipt.operationId;
    const resume = pending.get(id);
    if (!resume) {
      throw new Error("Operation was not scheduled");
    }
    return { id, resume };
  }
  return { service, controller, work, run, start, pending };
}

it("executes only in the admitted session and keeps results out of other sessions", async () => {
  const { service, start, run } = harness();
  const { id, resume } = await start();
  const get = { action: "get", operationId: id };
  await expect(service.execute({ ...activity, sessionId: "other" }, get)).rejects.toThrow(
    /not found/,
  );
  expect(run).not.toHaveBeenCalled();
  await resume();
  expect(run).toHaveBeenCalledTimes(1);
  await expect(service.execute(activity, get)).resolves.toMatchObject({
    state: "succeeded",
    stdout: "ready",
  });
  service.close();
  await expect(service.execute(activity, get)).rejects.toThrow();
});
it("discards a background operation admitted for a replacement session", async () => {
  const { start, service, pending, run } = harness("replacement");
  await expect(start()).rejects.toThrow(/No recoverable session authority/);
  expect(pending.size).toBe(0);
  expect(run).not.toHaveBeenCalled();
  await expect(service.execute(activity, { action: "recent" })).resolves.toEqual({
    operations: [],
  });
});
it("does not run a queued operation if session authority has been revoked", async () => {
  const { work, start, run, service } = harness();
  const { id, resume } = await start();
  work.run = async () => ({ status: "unavailable", reason: "Session access changed" });
  await resume();
  expect(run).not.toHaveBeenCalled();
  await expect(
    service.execute(activity, { action: "get", operationId: id }),
  ).resolves.toMatchObject({ ok: false, state: "failed" });
});
it("cancels exactly one accepted job before its process starts", async () => {
  const { service, start, run } = harness();
  const { id, resume } = await start();
  const cancel = { action: "cancel", operationId: id };
  await expect(service.execute(activity, cancel)).rejects.toThrow(/approval/);
  const response = await service.approval(activity, cancel);
  response?.onResolution("allow-once");
  await service.execute(activity, cancel);
  await resume();
  expect(run).not.toHaveBeenCalled();
  await expect(
    service.execute(activity, { action: "get", operationId: id }),
  ).resolves.toMatchObject({ state: "cancelled" });
});
