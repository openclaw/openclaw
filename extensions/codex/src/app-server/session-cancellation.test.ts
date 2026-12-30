import { setTimeout as sleep } from "node:timers/promises";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it, vi } from "vitest";
import {
  bindingStoreKey,
  CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
  CODEX_APP_SERVER_BINDING_NAMESPACE,
  createCodexAppServerBindingStore,
} from "./session-binding.js";
import { createCodexSqliteTestBindingStateStore } from "./session-binding.sqlite.test-helpers.js";
import { createCodexTestBindingStore } from "./session-binding.test-helpers.js";
import { withCodexSessionDescendantCancellation } from "./session-cancellation.js";

const fixtures: Awaited<ReturnType<typeof createOpenClawTestState>>[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawStateDatabaseAsync();
  resetPluginStateStoreForTests();
  for (const fixture of fixtures.splice(0)) {
    await fixture.cleanup();
  }
});

function holdBindingWrite(key: string) {
  const entered = createDeferred<void>();
  const sends: Array<() => void> = [];
  // oxlint-disable-next-line typescript/unbound-method -- call supplies the intercepted worker receiver.
  const post = Worker.prototype.postMessage;
  const spy = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
    this: Worker,
    message,
    transferList,
  ) {
    const request = asOptionalRecord(message);
    const command =
      request?.type === "execute" && request.input instanceof Uint8Array
        ? asOptionalRecord(deserialize(request.input))
        : undefined;
    if (
      /^pluginState\.(compareUpdate|delete)$/.test(String(command?.type)) &&
      asOptionalRecord(command?.input)?.key === key
    ) {
      sends.push(() => post.call(this, message, transferList));
      entered.resolve();
      return;
    }
    post.call(this, message, transferList);
  });
  return {
    entered: entered.promise,
    release() {
      spy.mockRestore();
      sends.splice(0).forEach((send) => send());
    },
  };
}

it("reports an unavailable cancellation binding reader without claiming descendants stopped", async () => {
  const bindingStore = createCodexTestBindingStore();
  const session = {
    kind: "session" as const,
    agentId: "main",
    sessionKey: "agent:main:unavailable-cancellation",
    sessionId: "unavailable-cancellation-session",
  };
  await bindingStore.mutate(session, {
    kind: "set",
    binding: { threadId: "owned-thread", clientId: "owned-client", cwd: "/repo" },
  });
  vi.spyOn(bindingStore, "prepareGuard").mockResolvedValueOnce(undefined);
  const signalParent = vi.fn(async () => "stopped");

  await expect(
    withCodexSessionDescendantCancellation(
      bindingStore,
      { ...session, assertCurrent: () => {}, acceptsRequest: () => true },
      signalParent,
    ),
  ).rejects.toThrow("Codex descendant cancellation binding reader is unavailable");
  expect(signalParent).not.toHaveBeenCalled();
  expect(bindingStore.read(session)?.threadId).toBe("owned-thread");
});

it.each([
  { change: "metadata", patch: { model: "next-model" }, outcome: "stopped" },
  {
    change: "client",
    patch: { clientId: "next-client" },
    outcome: "Error: Codex descendant cancellation binding changed",
  },
  {
    change: "undisclosed",
    patch: undefined,
    outcome: "Error: Plugin state authority is unavailable",
  },
])(
  "handles a pending binding $change write during Stop",
  async ({ patch, outcome }) => {
    const fixture = await createOpenClawTestState({
      prefix: "codex-stop-pending-binding-",
      layout: "state-only",
      applyEnv: false,
    });
    fixtures.push(fixture);
    const state = createCodexSqliteTestBindingStateStore({
      namespace: CODEX_APP_SERVER_BINDING_NAMESPACE,
      maxEntries: CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
      overflowPolicy: "reject-new",
      env: { ...process.env, OPENCLAW_STATE_DIR: fixture.stateDir },
    });
    const bindingStore = createCodexAppServerBindingStore(state);
    const session = {
      kind: "session" as const,
      agentId: "main",
      sessionKey: "agent:main:pending-binding",
      sessionId: "pending-binding-session",
    };
    await bindingStore.mutate(session, {
      kind: "set",
      binding: { threadId: "owned-thread", clientId: "owned-client", cwd: "/repo" },
    });
    const warm = await bindingStore.prepareRead(session);
    warm?.release();
    const gate = holdBindingWrite(bindingStoreKey(session));
    let write: Promise<boolean> | undefined;
    const readAsync = bindingStore.readAsync.bind(bindingStore);
    vi.spyOn(bindingStore, "readAsync").mockImplementationOnce(async (identity) => {
      const binding = await readAsync(identity);
      write = patch
        ? bindingStore.mutate(session, { kind: "patch", threadId: "owned-thread", patch })
        : state.asyncReads.delete(bindingStoreKey(session));
      await gate.entered;
      return binding;
    });
    const signalParent = vi.fn(async () => "stopped");
    try {
      const stop = withCodexSessionDescendantCancellation(
        bindingStore,
        { ...session, assertCurrent: () => {}, acceptsRequest: () => true },
        signalParent,
      ).catch((error: unknown) => String(error));
      const settled = await Promise.race([
        stop,
        gate.entered.then(() => sleep(5_000, "still waiting for the binding write")),
      ]);
      expect(settled).toBe(outcome);
      expect(signalParent).toHaveBeenCalledTimes(outcome === "stopped" ? 1 : 0);
    } finally {
      gate.release();
      await expect(write).resolves.toBe(true);
    }
  },
  30_000,
);
