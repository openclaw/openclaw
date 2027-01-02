import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  AcpxRuntime as BaseAcpxRuntime,
  RequestedModelUnsupportedError,
  type AcpSessionStore,
} from "acpx/runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "openclaw/plugin-sdk/process-runtime";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  createHeldCall,
  createTestGate,
  ownerRuntimeOptions,
  promptJson,
  withProcessRuntime,
} from "./runtime-process.test-support.js";
import { acpxOperationScope, createResetAwareSessionStore } from "./runtime-session-store.js";
import { admissionRetentionEntrypoint } from "./runtime.admission-retention-entrypoint.test-support.js";
import { AcpxRuntime } from "./runtime.js";
import {
  makeRuntime,
  makeManagedRuntime,
  makeEmptySessionStore,
  makeSessionStore,
} from "./runtime.test-support.js";

type RuntimeHandle = Awaited<ReturnType<AcpxRuntime["ensureSession"]>>;
const admissionTarget = { sessionKey: "admission-project", agentId: "main" };
const admissionInput = { ...admissionTarget, agent: "fixture", mode: "persistent" as const };

afterEach(() => vi.restoreAllMocks());

function withFixture(run: Parameters<typeof withProcessRuntime>[1]) {
  return withProcessRuntime("acpx-admission", run, {
    openclawToolsMcpBridgeEnabled: true,
    mcpServers: [{ name: "openclaw-tools", command: process.execPath, args: [], env: [] }],
  });
}

async function persistedHandle(runtime: AcpxRuntime) {
  try {
    return await runtime.ensureSession(admissionInput);
  } finally {
    await runtime.shutdown();
  }
}

const readContext = (runtime: AcpxRuntime, handle: RuntimeHandle): Promise<unknown> =>
  promptJson(runtime, handle, "show context", "admission-proof");

type Gate = ReturnType<typeof createTestGate>;
async function atGate(
  gate: Gate,
  pending: Parameters<Gate["settle"]>,
  runtime: AcpxRuntime | undefined,
  run: () => Promise<void>,
) {
  try {
    await gate.entered;
    await run();
  } finally {
    await gate.settle(...pending);
    await runtime?.shutdown();
  }
}

it("preserves a queued same-key admission when its predecessor fails", async () => {
  await withFixture(async ({ create }) => {
    const launch = createTestGate();
    let launches = 0;
    const runtime = create({
      processLifecycle: {
        onBeforeSpawn: async () => {
          if (++launches === 1) {
            await launch.hold();
            throw new Error("first launch failed");
          }
        },
      },
    });
    const first = runtime.ensureSession(admissionInput);
    const rejected = expect(first).rejects.toThrow("first launch failed");
    const pending: Promise<unknown>[] = [first];
    await atGate(launch, pending, undefined, async () => {
      const second = runtime.ensureSession(admissionInput);
      pending.push(second);
      launch.release();
      await rejected;
      const handle = await second;
      expect(handle.sessionKey).toBe(admissionTarget.sessionKey);
      expect(await readContext(runtime, handle)).toMatchObject({
        sessionId: handle.backendSessionId,
        history: ["show context"],
      });
    });
  });
}, 25_000);

const gatewayServer = (bearer: string) => ({
  type: "http" as const,
  name: "openclaw",
  url: "http://127.0.0.1:1/mcp",
  headers: [{ name: "Authorization", value: `Bearer ${bearer}` }],
});
const userServer = { name: "user-server", command: process.execPath, args: [], env: [] };
const nativeInput = (mcpServers?: ReturnType<typeof gatewayServer>[]) => ({
  ...admissionInput,
  bridgeSession: { ...admissionTarget, native: true, ...(mcpServers ? { mcpServers } : {}) },
});

it.each(["ensure", "receipt"] as const)(
  "abandons an unadopted private worker after %s rejects",
  async (failure) => {
    const live = new Set<string>();
    await withProcessRuntime(
      "acpx-private-admission-failure",
      async ({ runtime, store }) => {
        const input = nativeInput([gatewayServer("attached")]);
        const fault = new Error("rejected private admission");
        const upstream = vi.spyOn(BaseAcpxRuntime.prototype, "ensureSession");
        let backendSessionId: string | undefined;
        let recordId: string | undefined;
        upstream.mockImplementationOnce(async function (this: BaseAcpxRuntime, request) {
          upstream.mockRestore();
          const handle = await this.ensureSession(request);
          backendSessionId = handle.backendSessionId;
          recordId = handle.acpxRecordId;
          if (failure === "ensure") {
            throw fault;
          }
          return handle;
        });
        await expect(
          runtime.ensureSession({
            ...input,
            onPreflightRelease: () => {
              throw fault;
            },
          }),
        ).rejects.toThrow(fault.message);
        expect(live.size).toBe(0);
        expect(await store.load(recordId!)).toMatchObject({
          acpSessionId: backendSessionId,
          closed: false,
        });
        const receive = vi.fn<(release: () => Promise<void>) => void>();
        const reopened = await runtime.ensureSession({ ...input, onPreflightRelease: receive });
        expect(reopened.backendSessionId).toBe(backendSessionId);
        expect(receive).toHaveBeenCalledOnce();
        await receive.mock.calls[0]![0]();
      },
      {
        processLifecycle: {
          onSpawned: ({ launchId }) => {
            live.add(launchId);
          },
          onExit: ({ launchId }) => {
            live.delete(launchId);
          },
        },
      },
    );
  },
  25000,
);

it("does not latch non-native tool ownership on a cold persisted status read before native admission", async () => {
  await withFixture(async ({ runtime: seed, create }) => {
    const initial = await persistedHandle(seed);
    const runtime = create();
    try {
      const coldHandle = await runtime.findSession({
        ...admissionTarget,
        agent: admissionInput.agent,
      });
      expect(coldHandle?.backendSessionId).toBe(initial.backendSessionId);
      await expect(runtime.getStatus({ handle: coldHandle! })).resolves.toMatchObject({
        backendSessionId: initial.backendSessionId,
      });
      const nativeHandle = await runtime.ensureSession(nativeInput());
      expect(nativeHandle.backendSessionId).toBe(initial.backendSessionId);
      expect(await readContext(runtime, nativeHandle)).toMatchObject({
        sessionId: initial.backendSessionId,
      });
      await expect(runtime.getStatus({ handle: nativeHandle })).resolves.toMatchObject({
        backendSessionId: initial.backendSessionId,
      });
      await expect(runtime.ensureSession(admissionInput)).rejects.toMatchObject({
        code: "ACP_TURN_FAILED",
        detailCode: "ACPX_TOOL_OWNERSHIP_CHANGED",
        message: "ACP session tool ownership changed.",
      });
    } finally {
      await runtime.shutdown();
    }
  });
}, 25_000);

it("reads status through the active post-reset private delegate once admitted", async () => {
  const {
    runtime,
    original,
    handle: successor,
    delegate: successorRuntime,
  } = await resetRuntime("warm-status-delegate");
  const originalStatus = vi
    .spyOn(original, "getStatus")
    .mockRejectedValue(new Error("pre-reset delegate should not serve warm status"));
  const successorStatus = vi
    .spyOn(successorRuntime, "getStatus")
    .mockResolvedValue({ backendSessionId: "warm-status-delegate" });
  try {
    await expect(runtime.getStatus({ handle: successor })).resolves.toMatchObject({
      backendSessionId: "warm-status-delegate",
    });
    expect(successorStatus).toHaveBeenCalledOnce();
    expect(originalStatus).not.toHaveBeenCalled();
  } finally {
    await runtime.shutdown();
  }
});

it("follows this turn's recovered backend ID before prompt delivery and through completion", async () => {
  await withProcessRuntime(
    "acpx-owned-reconnect",
    async ({ runtime: seed, create, directory, store }) => {
      const initial = await persistedHandle(seed);
      expect(initial.backendSessionId).toBeTruthy();
      await fs.rm(path.join(directory, initial.backendSessionId + ".json"));
      const runtime = create();
      const handle = await runtime.ensureSession(admissionInput);
      const prior = { ...handle };
      expect(handle.backendSessionId).toBe(initial.backendSessionId);
      const turn = runtime.startTurn({
        handle,
        text: "one message",
        mode: "prompt",
        requestId: "recovered-turn",
      });
      const terminal = turn.result;
      try {
        await turn.promptStarted;
        const saved = await store.load(handle.acpxRecordId!);
        expect(saved?.lastRequestId).toBe("recovered-turn");
        expect(handle.lastRequestId).toBe("recovered-turn");
        expect(saved?.acpSessionId).not.toBe(prior.backendSessionId);
        expect(handle.backendSessionId).toBe(saved?.acpSessionId);
        expect(handle.runtimeSessionName).toBe(prior.runtimeSessionName);
        // promptStarted precedes the peer's history write. Wait for that write to finish
        // before changing the same session file while the reply is still held.
        await vi.waitFor(
          async () => {
            expect(await fs.readFile(path.join(directory, "prompt-reply-entered"), "utf8")).toBe(
              handle.backendSessionId,
            );
          },
          { timeout: 5000 },
        );
        await runtime.setMode({ handle, mode: "review" });
        expect(
          JSON.parse(
            await fs.readFile(path.join(directory, handle.backendSessionId + ".json"), "utf8"),
          ).mode,
        ).toBe("review");
        await expect(runtime.getStatus({ handle })).resolves.toMatchObject({
          backendSessionId: saved?.acpSessionId,
        });
        await expect(runtime.getStatus({ handle: prior })).rejects.toMatchObject({
          detailCode: "ACPX_STALE_HANDLE",
        });
      } finally {
        await fs.writeFile(path.join(directory, "prompt-reply-release"), "release");
        await terminal;
      }
      expect(await terminal).toMatchObject({ status: "completed" });
      expect((await runtime.getStatus({ handle })).backendSessionId).toBe(handle.backendSessionId);
      expect(
        JSON.parse(
          await fs.readFile(path.join(directory, handle.backendSessionId + ".json"), "utf8"),
        ).history,
      ).toEqual(["one message"]);
    },
    { args: ["--hold-prompt-reply"] },
  );
}, 25000);

it.each([
  ["older", -1, false, false, "previous", false],
  ["same millisecond, invalidated ID", 0, false, false, "disk", false],
  ["same millisecond, unknown prior ID", 0, false, false, undefined, false],
  ["same millisecond, successor ID", 0, false, false, "previous", true],
  ["later, unknown prior ID", 1, false, false, undefined, true],
  ["closed", 1, true, false, "previous", false],
  ["reset pending", 1, false, true, "previous", false],
  ["invalid date", Number.NaN, false, false, "previous", false],
] as const)(
  "reset mark visibility: %s",
  async (_label, offset, closed, reset, invalidated, visible) => {
    const { baseStore } = makeManagedRuntime();
    const record = await baseStore.load();
    const store = createResetAwareSessionStore(baseStore);
    const now = Date.parse(record.createdAt);
    vi.spyOn(Date, "now").mockReturnValue(now);
    store.markFresh(record.acpxRecordId, invalidated);
    await baseStore.save({
      ...record,
      acpSessionId: "disk",
      createdAt: Number.isFinite(offset) ? new Date(now + offset).toISOString() : "invalid",
      closed,
      acpx: { ...record.acpx, reset_on_next_ensure: reset },
    });
    expect((await store.load(record.acpxRecordId))?.acpSessionId).toBe(
      visible ? "disk" : undefined,
    );
    expect(store.isFresh(record.acpxRecordId)).toBe(!visible);
  },
);

it("bounds reset marks and keeps refreshed marks until they expire", async () => {
  const { baseStore } = makeManagedRuntime();
  const store = createResetAwareSessionStore(baseStore);
  const record = await baseStore.load();
  const key = record.acpxRecordId;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(record.createdAt));
  store.markFresh(key);
  for (let i = 1; i < 1024; ++i) {
    store.markFresh(String(i));
  }
  store.markFresh(key);
  store.markFresh("new");
  expect(store.isFresh("1")).toBe(false);
  expect(store.isFresh(key)).toBe(true);
  clock.mockReturnValue(Date.parse(record.createdAt) + 3_600_001);
  store.markFresh("recent");
  expect(store.isFresh(key)).toBe(false);
  expect((await store.load(key))?.acpSessionId).toBe(record.acpSessionId);
  expect(store.isFresh("recent")).toBe(true);
});

it.each(["load", "save"] as const)(
  "does not clear a concurrent same-millisecond reset during %s",
  async (operation) => {
    const { baseStore } = makeManagedRuntime();
    const record = await baseStore.load();
    const key = record.acpxRecordId;
    const store = createResetAwareSessionStore(baseStore);
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(record.createdAt) - 1);
    store.markFresh(key);
    const gate = createTestGate();
    if (operation === "load") {
      baseStore.load.mockImplementationOnce(async () => {
        await gate.hold();
        return record;
      });
    } else {
      baseStore.save.mockImplementationOnce(async () => {
        await gate.hold();
      });
    }
    const pending = operation === "load" ? store.load(key) : store.save(record);
    try {
      await gate.entered;
      store.markFresh(key);
      gate.release();
      expect(await pending).toBeUndefined();
      expect(store.isFresh(key)).toBe(true);
    } finally {
      await gate.settle(pending);
    }
  },
);

it("reuses a sibling runtime's post-reset persistent record instead of creating a second backend session", async () => {
  await withProcessRuntime("acpx-sibling-reset", async ({ runtime: first, create, store }) => {
    const second = create();
    const original = await first.ensureSession(admissionInput);
    expect((await second.ensureSession(admissionInput)).backendSessionId).toBe(
      original.backendSessionId,
    );
    const instant = new Date();
    vi.useFakeTimers({ toFake: ["Date"] });
    let successor: RuntimeHandle;
    try {
      vi.setSystemTime(instant);
      await Promise.all([
        first.prepareFreshSession(admissionTarget),
        second.prepareFreshSession(admissionTarget),
      ]);
      successor = await first.ensureSession(admissionInput);
      expect((await store.load(successor.acpxRecordId!))?.createdAt).toBe(instant.toISOString());
    } finally {
      vi.useRealTimers();
    }
    expect(successor.backendSessionId).not.toBe(original.backendSessionId);
    expect((await promptJson(first, successor, "after reset")).history).toEqual(["after reset"]);
    expect(successor.lastRequestId).toBe("after reset");
    const recovered = await second.ensureSession(admissionInput);
    expect(recovered.backendSessionId).toBe(successor.backendSessionId);
    expect((await promptJson(second, recovered, "sibling turn")).history).toEqual([
      "after reset",
      "sibling turn",
    ]);
    expect((await store.load(successor.acpxRecordId!))?.acpSessionId).toBe(
      successor.backendSessionId,
    );
  });
}, 25000);

it("re-attaches a native session with each turn's Gateway tool server", async () => {
  await withProcessRuntime(
    "acpx-native-tools",
    async ({ runtime }) => {
      const first = await runtime.ensureSession(nativeInput([gatewayServer("turn-1")]));
      expect(await runtime.advertisesHttpMcp({ handle: first })).toBe(true);
      expect(await readContext(runtime, first)).toMatchObject({
        mcpServers: [userServer, gatewayServer("turn-1")],
      });
      await runtime.close({
        handle: first,
        reason: "native-tools-reattach",
        discardPersistentState: false,
      });
      const second = await runtime.ensureSession(nativeInput([gatewayServer("turn-2")]));
      expect(await readContext(runtime, second)).toMatchObject({
        loadedMcpServers: [userServer, gatewayServer("turn-2")],
      });
    },
    {
      args: ["--http-mcp"],
      openclawToolsMcpBridgeEnabled: true,
      mcpServers: [{ ...userServer, name: "openclaw-tools" }, userServer],
    },
  );
}, 25_000);

it("reports no HTTP tool servers for an agent that does not advertise them", async () => {
  await withFixture(async ({ runtime }) => {
    const handle = await runtime.ensureSession(nativeInput());
    expect(await runtime.advertisesHttpMcp({ handle })).toBe(false);
  });
}, 25_000);

it("keeps the Gateway's managed tool bridges away when core serves a native session no tools", async () => {
  await withFixture(async ({ runtime }) => {
    const handle = await runtime.ensureSession(nativeInput([]));
    expect(await readContext(runtime, handle)).toMatchObject({ mcpServers: [] });
  });
}, 25_000);

it.each([[undefined], [[gatewayServer("turn-1")]]])(
  "gives a contained session only the Gateway tool server it offers: %j",
  async (offered) => {
    await withProcessRuntime(
      "acpx-contained-tools",
      async ({ runtime }) => {
        const input = nativeInput(offered);
        const handle = await runtime.ensureSession({
          ...input,
          bridgeSession: { ...input.bridgeSession, contained: true },
        });
        expect(await readContext(runtime, handle)).toMatchObject({ mcpServers: offered ?? [] });
      },
      { args: ["--http-mcp"], mcpServers: [{ ...userServer, name: "openclaw" }] },
    );
  },
  25_000,
);

it("fails the launch when a configured server already uses the Gateway tool server's name", async () => {
  await withProcessRuntime(
    "acpx-native-tools-collision",
    async ({ runtime }) => {
      await expect(runtime.ensureSession(nativeInput([gatewayServer("turn-1")]))).rejects.toThrow(
        'The acpx mcpServers setting defines "openclaw"',
      );
    },
    { args: ["--http-mcp"], mcpServers: [{ ...userServer, name: "openclaw" }] },
  );
}, 25_000);

it("retains captured stored-record custody when admission later fails", async () => {
  await withFixture(async ({ runtime: initial, create, store }) => {
    const existing = await persistedHandle(initial);
    let loads = 0;
    const runtime = create({
      sessionStore: {
        load: async (key) => {
          if (++loads === 2) {
            throw new Error("SDK record lookup failed");
          }
          return await store.load(key);
        },
        save: (record) => store.save(record),
      },
    });
    await expect(runtime.ensureSession(admissionInput)).rejects.toThrow("SDK record lookup failed");
    const handle = await runtime.ensureSession(admissionInput);
    expect(handle.backendSessionId).toBe(existing.backendSessionId);
    expect(await readContext(runtime, handle)).toMatchObject({
      sessionId: existing.backendSessionId,
    });
  });
}, 25_000);

it("retains failed private-runtime cleanup for service shutdown", async () => {
  await withFixture(async ({ create }) => {
    const cleanupAttempted = createDeferred<void>();
    const cleanupError = new Error("private runtime cleanup uncertain");
    let shutdown: MockInstance<() => Promise<void>> | undefined;
    let firstCleanup: Promise<void> | undefined;
    const runtime = create({
      processLifecycle: {
        onBeforeSpawn: async () => {
          const generation = acpxOperationScope.getStore()?.generation;
          if (!generation?.delegate) {
            throw new Error("missing private admission runtime");
          }
          expect(generation.afterReset).toBe(true);
          shutdown = vi.spyOn(generation.delegate, "shutdown").mockImplementationOnce(() => {
            firstCleanup = Promise.reject(cleanupError);
            cleanupAttempted.resolve();
            return firstCleanup;
          });
          throw new Error("launch failed before admission");
        },
      },
    });
    await runtime.prepareFreshSession(admissionTarget);
    await expect(runtime.ensureSession(admissionInput)).rejects.toThrow(
      "launch failed before admission",
    );
    await cleanupAttempted.promise;
    await expect(firstCleanup).rejects.toBe(cleanupError);
    expect(shutdown).toHaveBeenCalledOnce();
    await runtime.shutdown();
    expect(shutdown).toHaveBeenCalledTimes(2);
  });
}, 25_000);

it("keeps a pending persisted-handle config snapshot through a failed ensure", async () => {
  await withFixture(async ({ runtime: initial, create, store, state }) => {
    const handle = await persistedHandle(initial);
    const registry = ownerRuntimeOptions(state.root).agentRegistry;
    const snapshot = createHeldCall(store.load.bind(store));
    let holdFirstRead = true;
    let failAdmission = false;
    const runtime = create({
      agentRegistry: {
        resolve: (agent) => {
          if (failAdmission && agent === admissionInput.agent) {
            failAdmission = false;
            throw new Error("concurrent admission preparation failed");
          }
          return registry.resolve(agent);
        },
        list: () => registry.list(),
      },
      sessionStore: {
        load: async (key) => {
          if (holdFirstRead) {
            holdFirstRead = false;
            return snapshot.call(key);
          }
          return await store.load(key);
        },
        save: (record) => store.save(record),
      },
    });
    const operation = runtime.setConfigOption({ handle, key: "tone", value: "brief" });
    void operation.catch(() => {});
    await atGate(snapshot, [operation], undefined, async () => {
      failAdmission = true;
      await expect(runtime.ensureSession(admissionInput)).rejects.toThrow(
        "concurrent admission preparation failed",
      );
      snapshot.release();
      await operation;
      expect(await readContext(runtime, handle)).toMatchObject({
        sessionId: handle.backendSessionId,
        tone: "brief",
      });
    });
  });
}, 25_000);

const resetSessionKey = "agent:codex:acp:binding:test";
const resetHandle = {
  sessionKey: resetSessionKey,
  backend: "acpx",
  runtimeSessionName: resetSessionKey,
};
const freshRecord = {
  acpxRecordId: resetSessionKey,
  name: resetSessionKey,
  acpSessionId: "fresh-session",
};

function makePersistedRuntime(acpxRecordId = resetSessionKey) {
  const oldRecord: Record<string, unknown> = {
    acpxRecordId,
    name: resetSessionKey,
    acpSessionId: "old-session",
  };
  const baseStore = makeSessionStore(oldRecord);
  return { ...makeRuntime(baseStore), baseStore, oldRecord };
}

async function ensureFresh(
  { runtime, baseStore, ensure }: ReturnType<typeof makeManagedRuntime>,
  handle: Awaited<ReturnType<typeof ensure>>,
  id: string,
) {
  const wrappedStore: AcpSessionStore = Reflect.get(runtime, "sessionStore");
  const record = { ...(await baseStore.load()), acpSessionId: id, closed: false };
  const create = vi
    .spyOn(BaseAcpxRuntime.prototype, "ensureSession")
    .mockImplementationOnce(async () => {
      await wrappedStore.save(record);
      return { ...handle, backendSessionId: id };
    });
  try {
    const next = await ensure();
    const delegate = create.mock.contexts[0];
    if (!(delegate instanceof BaseAcpxRuntime)) {
      throw new Error("Fresh session did not use an ACPX runtime");
    }
    return { handle: next, delegate };
  } finally {
    create.mockRestore();
  }
}

async function resetRuntime(id: string) {
  const fixture = makeManagedRuntime();
  const previous = await fixture.ensure();
  const original = Reflect.get(fixture.runtime, "delegate") as BaseAcpxRuntime;
  await fixture.runtime.prepareFreshSession(fixture.target);
  return { ...fixture, original, ...(await ensureFresh(fixture, previous, id)) };
}

describe("AcpxRuntime reset generation custody", () => {
  it.each(["success", "failure"])(
    "discards a status %s from a generation retired during the read",
    async (outcome) => {
      const { runtime, target, delegate, handle } = await resetRuntime("pending-status");
      const status = createHeldCall(async () => {
        if (outcome === "failure") {
          throw new Error("ACP session not found");
        }
        return { backendSessionId: handle.backendSessionId };
      });
      vi.spyOn(delegate, "getStatus").mockImplementationOnce(status.call);
      const pending = runtime.getStatus({ handle });
      const rejected = expect(pending).rejects.toMatchObject({
        detailCode: "ACPX_GENERATION_SUPERSEDED",
      });
      await atGate(status, [pending], runtime, async () => {
        await runtime.prepareFreshSession(target);
        status.release();
        await rejected;
      });
    },
  );

  it("preserves a status failure when the generation stays current", async () => {
    const { runtime, delegate, handle } = await resetRuntime("current-status");
    const failure = new Error("ACP session not found");
    vi.spyOn(delegate, "getStatus").mockRejectedValueOnce(failure);
    try {
      await expect(runtime.getStatus({ handle })).rejects.toBe(failure);
    } finally {
      await runtime.shutdown();
    }
  });

  it("isolates cold post-reset status reads from the retired shared delegate without latching tool ownership", async () => {
    const { runtime, target, baseStore, ensure } = makeManagedRuntime();
    const wrappedStore: AcpSessionStore = Reflect.get(runtime, "sessionStore");
    const previous = await ensure();
    const sharedDelegate = Reflect.get(runtime, "delegate");
    if (!(sharedDelegate instanceof BaseAcpxRuntime)) {
      throw new Error("Expected shared ACPX delegate");
    }
    const staleRecord = { ...(await baseStore.load()), acpSessionId: "stale-pre-reset" };
    await runtime.prepareFreshSession(target);

    const siblingSuccessor = {
      ...(await baseStore.load()),
      acpSessionId: "sibling-successor-session",
      closed: false,
    };
    await baseStore.save(siblingSuccessor);

    const coldHandle = {
      ...target,
      backend: previous.backend,
      runtimeSessionName: previous.runtimeSessionName,
      backendSessionId: siblingSuccessor.acpSessionId,
    };

    const statusCalls: BaseAcpxRuntime[] = [];
    const statusSpy = vi
      .spyOn(BaseAcpxRuntime.prototype, "getStatus")
      .mockImplementation(async function (this: BaseAcpxRuntime) {
        statusCalls.push(this);
        if (this === sharedDelegate) {
          await wrappedStore.save(staleRecord);
        }
        const current = await wrappedStore.load(target.sessionKey);
        return { backendSessionId: current?.acpSessionId };
      });

    const ensureCalls: BaseAcpxRuntime[] = [];
    const ensureSpy = vi
      .spyOn(BaseAcpxRuntime.prototype, "ensureSession")
      .mockImplementation(async function (this: BaseAcpxRuntime) {
        ensureCalls.push(this);
        return { ...coldHandle, backendSessionId: siblingSuccessor.acpSessionId };
      });

    try {
      const status = await runtime.getStatus({ handle: coldHandle });
      expect(statusCalls).toHaveLength(1);
      expect(statusCalls[0]).not.toBe(sharedDelegate);
      expect(status.backendSessionId).toBe("sibling-successor-session");
      expect(await baseStore.load()).toMatchObject({
        acpSessionId: "sibling-successor-session",
      });

      const admitted = await runtime.ensureSession({
        ...target,
        agent: "codex",
        mode: "persistent",
        bridgeSession: { sessionKey: target.sessionKey, agentId: "main", native: true },
      });
      expect(admitted.backendSessionId).toBe("sibling-successor-session");
      expect(ensureCalls).toHaveLength(1);
      expect(ensureCalls[0]).toBe(statusCalls[0]);

      await expect(
        runtime.ensureSession({
          ...target,
          agent: "codex",
          mode: "persistent",
        }),
      ).rejects.toMatchObject({
        detailCode: "ACPX_TOOL_OWNERSHIP_CHANGED",
      });
    } finally {
      statusSpy.mockRestore();
      ensureSpy.mockRestore();
      await runtime.shutdown();
    }
  });

  it("retires the private delegate after a cold post-reset status read with no open record", async () => {
    const { runtime, target, baseStore, ensure } = makeManagedRuntime();
    const previous = await ensure();
    const sharedDelegate = Reflect.get(runtime, "delegate");
    if (!(sharedDelegate instanceof BaseAcpxRuntime)) {
      throw new Error("Expected shared ACPX delegate");
    }
    await runtime.prepareFreshSession(target);

    const coldHandle = {
      ...target,
      backend: previous.backend,
      runtimeSessionName: previous.runtimeSessionName,
      backendSessionId: previous.backendSessionId,
    };

    const statusCalls: BaseAcpxRuntime[] = [];
    const statusSpy = vi
      .spyOn(BaseAcpxRuntime.prototype, "getStatus")
      .mockImplementation(async function (this: BaseAcpxRuntime) {
        statusCalls.push(this);
        return { backendSessionId: undefined };
      });
    const shutdownSpy = vi.spyOn(BaseAcpxRuntime.prototype, "shutdown");

    try {
      await runtime.getStatus({ handle: coldHandle });
      expect(statusCalls).toHaveLength(1);
      expect(statusCalls[0]).not.toBe(sharedDelegate);
      expect(await baseStore.load()).toMatchObject({ acpSessionId: previous.backendSessionId });
      await vi.waitFor(() => {
        expect(shutdownSpy.mock.contexts).toContain(statusCalls[0]);
      });
    } finally {
      statusSpy.mockRestore();
      shutdownSpy.mockRestore();
      await runtime.shutdown();
    }
  });

  it("fences persistence from a runtime option that finishes after reset", async () => {
    const { runtime, wrappedStore, delegate, baseStore, oldRecord } =
      makePersistedRuntime("old-record");
    const mode = createHeldCall(() => wrappedStore.save({ ...oldRecord, sessionMode: "stale" }));
    vi.spyOn(delegate, "setMode").mockImplementation(mode.call);
    const pending = runtime.setMode({ handle: resetHandle, mode: "stale" });
    await atGate(mode, [pending], runtime, async () => {
      await runtime.prepareFreshSession({ sessionKey: resetSessionKey });
      await wrappedStore.save({ ...freshRecord, acpxRecordId: "fresh-record" });
      mode.release();
      await pending;
      expect(await baseStore.load(resetSessionKey)).toMatchObject({
        acpSessionId: "fresh-session",
      });
    });
  });

  it.each(["startup", "control"])(
    "does not retry a model reference after reset during %s rejection",
    async (operation) => {
      const sessionKey = "agent:catalog:acp:model-reset";
      const { runtime, delegate } = makeRuntime(makeEmptySessionStore());
      const rejectedModel = createHeldCall(async (): Promise<never> => {
        throw new RequestedModelUnsupportedError("Model is not advertised", "unadvertised-model");
      });
      const ensure = vi.spyOn(delegate, "ensureSession").mockImplementation(rejectedModel.call);
      const control = vi.spyOn(delegate, "setConfigOption").mockImplementation(rejectedModel.call);
      const pending =
        operation === "startup"
          ? runtime.ensureSession({
              sessionKey,
              agent: "catalog",
              mode: "persistent",
              model: "provider/model",
              modelExplicit: true,
            })
          : runtime.setConfigOption({
              handle: { sessionKey, backend: "acpx", runtimeSessionName: sessionKey },
              key: "model",
              value: "provider/model",
            });
      const rejected = expect(pending).rejects.toThrow("superseded by reset");
      await atGate(rejectedModel, [pending], runtime, async () => {
        await runtime.prepareFreshSession({ sessionKey });
        rejectedModel.release();
        await rejected;
        expect(operation === "startup" ? ensure : control).toHaveBeenCalledOnce();
      });
    },
  );

  it("keeps a fresh generation owned when an older discard close finishes late", async () => {
    const { runtime, wrappedStore, delegate, baseStore, oldRecord } = makePersistedRuntime();
    const closingRecord = createHeldCall(async () => {
      expect(await wrappedStore.load(resetSessionKey)).toBe(oldRecord);
      oldRecord.closed = true;
      oldRecord.acpx = { reset_on_next_ensure: true };
      await wrappedStore.save(oldRecord);
    });
    vi.spyOn(delegate, "close").mockImplementation(closingRecord.call);
    const input = {
      handle: resetHandle,
      reason: "new-in-place-reset",
      discardPersistentState: true,
    };
    const closing = runtime.close(input);
    await atGate(closingRecord, [closing], runtime, async () => {
      expect(await wrappedStore.load(resetSessionKey)).toBeUndefined();
      await runtime.prepareFreshSession({ sessionKey: resetSessionKey });
      await wrappedStore.save(freshRecord);
      closingRecord.release();
      await closing;
      expect(await baseStore.load(resetSessionKey)).toMatchObject({
        acpSessionId: "fresh-session",
      });
      expect(await wrappedStore.load(resetSessionKey)).toMatchObject({
        acpSessionId: "fresh-session",
      });
    });
  });

  it("preserves persisted session ownership after close persistence fails", async () => {
    const { runtime, target, baseStore, ensure } = makeManagedRuntime();
    const handle = await ensure();
    baseStore.save.mockRejectedValueOnce(new Error("close failed"));
    await expect(runtime.close({ handle, reason: "closed" })).rejects.toThrow("close failed");
    expect((await baseStore.load()).closed).toBe(false);
    const next = await ensure();
    expect(next).toMatchObject({ ...target, backendSessionId: handle.backendSessionId });
    await runtime.close({ handle: next, reason: "closed" });
    await runtime.shutdown();
  });

  it("keeps successor persistence when overlapping post-reset closes settle", async () => {
    const fixture = await resetRuntime("prior-reset-session");
    const { runtime, target, baseStore, handle } = fixture;
    const save = createHeldCall(baseStore.save.getMockImplementation()!);
    baseStore.save.mockImplementationOnce(save.call);
    const firstClose = runtime.close({ handle, reason: "older close" });
    const pending: Promise<unknown>[] = [firstClose];
    await atGate(save, pending, undefined, async () => {
      const secondClose = runtime.close({ handle, reason: "concurrent close" });
      pending.push(secondClose);
      await runtime.prepareFreshSession(target);
      const successor = ensureFresh(fixture, handle, "successor-session");
      save.release();
      const { handle: next } = await successor;
      await Promise.all([firstClose, secondClose]);
      expect(next.backendSessionId).toBe("successor-session");
      expect(await baseStore.load()).toMatchObject({
        acpSessionId: "successor-session",
        closed: false,
      });
      await runtime.close({ handle: next, reason: "final close" });
      await runtime.shutdown();
    });
  });
  it("keeps ordinary close and reopen off the blocked pre-reset runtime", async () => {
    const {
      runtime,
      ensure,
      original,
      handle: successor,
      delegate: successorRuntime,
    } = await resetRuntime("isolated-successor");
    const shutdown = vi.spyOn(successorRuntime, "shutdown");
    const blocked = vi
      .spyOn(original, "ensureSession")
      .mockRejectedValue(new Error("pre-reset runtime is still blocked"));
    try {
      await runtime.close({ handle: successor, reason: "ordinary close" });
      expect(shutdown).toHaveBeenCalledOnce();
      await shutdown.mock.results[0]!.value;
      const reopened = await ensure();
      expect(reopened.backendSessionId).toBe(successor.backendSessionId);
      expect(blocked).not.toHaveBeenCalled();
      await runtime.close({ handle: reopened, reason: "final close" });
    } finally {
      await runtime.shutdown();
    }
  });

  it("does not allocate a reset runtime after shutdown during a close snapshot", async () => {
    const { runtime, target, baseStore, ensure } = makeManagedRuntime();
    const previous = await ensure();
    await runtime.prepareFreshSession(target);
    const handle = {
      ...target,
      backend: previous.backend,
      runtimeSessionName: previous.runtimeSessionName,
      backendSessionId: previous.backendSessionId,
    };
    const record = await baseStore.load();
    const snapshot = createHeldCall(async () => record);
    baseStore.load.mockImplementationOnce(snapshot.call);
    const close = vi.spyOn(BaseAcpxRuntime.prototype, "close");
    const closing = runtime.close({ handle, reason: "discard", discardPersistentState: true });
    void closing.catch(() => {});
    await atGate(snapshot, [closing], runtime, async () => {
      await runtime.shutdown();
      snapshot.release();
      await expect(closing).rejects.toThrow("ACP runtime is shut down");
      expect(close).not.toHaveBeenCalled();
    });
  });

  it("waits for every post-reset runtime during service shutdown and rejects new work", async () => {
    const {
      runtime,
      ensure,
      delegate: successorRuntime,
    } = await resetRuntime("shutdown-successor");
    const successorShutdown = createTestGate();
    const shutdown = vi
      .spyOn(BaseAcpxRuntime.prototype, "shutdown")
      .mockImplementation(async function (this: BaseAcpxRuntime) {
        if (this === successorRuntime) {
          await successorShutdown.hold();
        }
      });
    let settled = false;
    const closing = runtime.shutdown().then(() => {
      settled = true;
    });
    try {
      await Promise.race([
        successorShutdown.entered,
        closing.then(() => {
          throw new Error("Shutdown settled before reaching the successor runtime");
        }),
      ]);
      expect(settled).toBe(false);
      await expect(ensure()).rejects.toThrow("ACP runtime is shut down");
      successorShutdown.release();
      await closing;
      expect(shutdown).toHaveBeenCalledTimes(2);
    } finally {
      successorShutdown.release();
      await closing;
    }
  });
});

it.each(["initial", "after-reset"])(
  "collects unused %s session owners while the runtime remains usable",
  async (scenario) => {
    await promisify(execFile)(
      process.execPath,
      [
        "--expose-gc",
        ...resolveRuntimeWorkerArgv(resolveRuntimeWorkerUrl(admissionRetentionEntrypoint)),
        scenario,
      ],
      { timeout: 20_000 },
    );
  },
  25_000,
);
