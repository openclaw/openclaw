import { expect, it, vi } from "vitest";
import { observeCodexCommandExit } from "./native-command-yield.js";
import { itemNotification } from "./protocol.test-helpers.js";
import {
  answerCompleted,
  retainSourceAuthority,
  runningCommand,
} from "./run-attempt-continuity.test-support.js";
import {
  createStartedThreadHarness,
  createTestParams,
  setCodexTestModelSupportsTools,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

it.each([
  "exit",
  "exit during inventory",
  "foreign inventory",
  "inventory unavailable",
  "revoked",
  "client closed",
] as const)("waits for exactly the original retained terminal: %s", async (scenario) => {
  const source = new AbortController();
  const release = vi.fn();
  const item = {
    type: "commandExecution",
    id: "command-1",
    processId: "572",
    exitCode: 7,
    status: "failed",
  };
  const exit = itemNotification("item/completed", item);
  const harness = createStartedThreadHarness(async (method) => {
    if (method !== "thread/backgroundTerminals/list") {
      return undefined;
    }
    if (scenario === "inventory unavailable") {
      throw new Error("inventory unavailable");
    }
    if (scenario === "exit during inventory") {
      await harness.notify(exit);
    }
    return {
      data: [
        {
          itemId: scenario === "foreign inventory" ? "foreign" : item.id,
          processId: item.processId,
        },
      ],
      nextCursor: null,
    };
  });
  const watch = await observeCodexCommandExit({
    client: harness.client,
    threadId: "thread-1",
    turnId: "turn-1",
    handle: "572",
    commands: () => new Map([[item.id, item.processId]]),
    ownsItem: () => true,
    source: { signal: source.signal, assertCurrent: () => source.signal.throwIfAborted(), release },
    signal: new AbortController().signal,
    timeoutMs: 2_000,
  });
  if (scenario === "foreign inventory" || scenario === "inventory unavailable") {
    expect(watch).toBeUndefined();
  } else {
    if (!watch) {
      throw new Error("expected retained terminal");
    }
    if (scenario === "revoked" || scenario === "client closed") {
      if (scenario === "revoked") {
        source.abort();
      } else {
        harness.client.close();
      }
      await expect(watch.exit).rejects.toThrow("watcher closed");
    } else {
      if (scenario === "exit") {
        const received = vi.fn();
        void watch.exit.then(received);
        for (const patch of [
          { threadId: "foreign" },
          { turnId: "foreign" },
          { item: { ...item, id: "foreign" } },
          { item: { ...item, processId: "999" } },
        ]) {
          await harness.notify({
            ...exit,
            params: { threadId: "thread-1", turnId: "turn-1", item, ...patch },
          });
        }
        expect(received).not.toHaveBeenCalled();
        await harness.notify(exit);
        await harness.notify(exit);
        expect(received).toHaveBeenCalledTimes(1);
      }
      await expect(watch.exit).resolves.toBe(7);
    }
    watch.release();
  }
  expect(release).toHaveBeenCalledTimes(1);
});

it("projects a native session handle to the host tool on the active app-server turn", async () => {
  const params = createTestParams();
  setCodexTestModelSupportsTools(params, true);
  const original = params.hostCapabilities.createToolSurfaceAsync!;
  type ToolOptions = NonNullable<Parameters<typeof original>[0]>;
  let observe: ToolOptions["observeCommandExit"];
  const source = new AbortController();
  params.hostCapabilities = {
    ...params.hostCapabilities,
    retainSourceAuthority: retainSourceAuthority(source.signal),
    async createToolSurfaceAsync(options, binding) {
      if (options?.observeCommandExit) {
        observe = options.observeCommandExit;
      }
      return original(options, binding);
    },
  };
  const item = runningCommand("tool-owned-command", "test-fixture", "572");
  const harness = createStartedThreadHarness(async (method) =>
    method === "thread/backgroundTerminals/list"
      ? { data: [{ itemId: item.id, processId: "572" }], nextCursor: null }
      : undefined,
  );
  const run = runCodexAppServerAttempt(params);
  try {
    await run.waitForTurnAccepted();
    await harness.notify(itemNotification("item/started", item));
    if (!observe) {
      throw new Error("Native command wait was absent from the prepared host tool surface");
    }
    const watch = await observe("572");
    if (!watch) {
      throw new Error("The active turn's command was not admitted");
    }
    try {
      await harness.notify(answerCompleted("Still running."));
      await run;
      await harness.notify(
        itemNotification("item/completed", {
          ...item,
          status: "completed",
          exitCode: 0,
          aggregatedOutput: "done",
        }),
      );
      await expect(watch.exit).resolves.toBe(0);
    } finally {
      watch.release();
    }
  } finally {
    source.abort();
    harness.close();
    await run.catch(() => {});
  }
});
