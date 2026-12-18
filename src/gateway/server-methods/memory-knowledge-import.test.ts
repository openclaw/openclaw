import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { readConfigFileSnapshotForWrite } from "../../config/io.js";
import type { RuntimeConfigWriteApplicationStatus } from "../../config/runtime-write-application.js";
import { resetPluginStateStoreForTests } from "../../plugin-state/plugin-state-store.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  consumeControlPlaneWriteBudget,
  CONTROL_PLANE_RATE_LIMIT_MAX_REQUESTS,
} from "../control-plane-rate-limit.js";
import { patchGatewayConfig } from "./config.js";
import { coreGatewayHandlers } from "./core-handlers.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const admission = vi.hoisted(() => ({
  current: true,
  directory: "",
  beforeCompare: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("./session-mutation-guards.js", () => ({
  readGatewayRequestMutationAuthority: vi.fn(() => ({
    assertCurrent() {
      if (!admission.current) {
        throw new Error("Request authority ended");
      }
    },
  })),
}));
vi.mock("../../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/io.js")>()),
  readConfigFileSnapshotForWrite: vi.fn(),
}));

vi.mock("./config.js", () => ({ patchGatewayConfig: vi.fn(async () => {}) }));
vi.mock("../../plugins/memory-runtime.js", () => ({
  getActiveMemorySearchManagerCore: () => {
    throw new Error("No active memory plugin");
  },
  isActiveMemoryProviderNative: vi.fn(),
  resolveActiveMemoryBackendConfig: vi.fn(),
}));
vi.mock("../../plugin-state/plugin-state-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../plugin-state/plugin-state-store.js")>();
  return {
    ...actual,
    createPluginStateKeyedStoreV2: <T>(
      ...args: Parameters<typeof actual.createPluginStateKeyedStoreV2<T>>
    ) => {
      const store = actual.createPluginStateKeyedStoreV2<T>(
        args[0],
        { ...args[1], env: { OPENCLAW_STATE_DIR: admission.directory } },
        args[2],
      );
      const compare = store.compareAndApply;
      store.compareAndApply = async (...input) => {
        const before = admission.beforeCompare;
        admission.beforeCompare = undefined;
        await before?.();
        return compare(...input);
      };
      return store;
    },
  };
});

async function createFixture() {
  admission.directory = await mkdtemp(path.join(tmpdir(), "memory-switch-"));
  const directory = admission.directory;
  onTestFinished(async () => {
    resetPluginStateStoreForTests();
    await rm(directory, { recursive: true, force: true });
  });
  admission.current = true;
  admission.beforeCompare = undefined;
  vi.mocked(patchGatewayConfig).mockReset().mockResolvedValue(undefined);
  const config = {
    agents: { entries: { ember: {}, birch: {} } },
    plugins: { allow: ["knowledge"] },
  };
  let snapshot: Awaited<ReturnType<typeof readConfigFileSnapshotForWrite>>["snapshot"] = {
    path: path.join(directory, "openclaw.json"),
    exists: true,
    raw: JSON.stringify(config),
    parsed: config,
    sourceConfig: config,
    resolved: config,
    valid: true,
    runtimeConfig: config,
    config,
    hash: "before",
    issues: [],
    warnings: [],
    legacyIssues: [],
  };
  vi.mocked(readConfigFileSnapshotForWrite).mockImplementation(async () => ({
    snapshot,
    writeOptions: {},
  }));
  const createHandler =
    () =>
    async (params: Record<string, unknown>, profileId = "requester-a") => {
      const respond = vi.fn();
      const options = {
        req: { type: "req", id: "memory-switch-test", method: "memory.knowledgeImport.state" },
        params,
        respond,
        client: { connId: directory, authenticatedUserProfile: { profileId }, connect: {} },
        context: {
          configRevisionProjector: { projectRawHash: (hash: string) => `revision:${hash}` },
          logGateway: { warn: vi.fn() },
        },
      } as unknown as GatewayRequestHandlerOptions;
      await coreGatewayHandlers["memory.knowledgeImport.state"]!(options);
      const [ok, payload, error] = respond.mock.calls[0]!;
      if (!ok) {
        throw new Error(error.message);
      }
      const dispatched = vi
        .mocked(patchGatewayConfig)
        .mock.calls.find(([request]) => request === options);
      if (dispatched) {
        const admitted = dispatched[0];
        expect(
          vi
            .mocked(readGatewayRequestMutationAuthority)
            .mock.calls.some(([request]) => request === admitted),
        ).toBe(true);
      }
      return payload as {
        intent: {
          id: string;
          hash?: string;
          completed: string[];
          plan?: unknown;
          failure?: string;
          finished?: boolean;
        } | null;
      };
    };
  return {
    config,
    createHandler,
    get snapshot() {
      return snapshot;
    },
    set snapshot(value: typeof snapshot) {
      snapshot = value;
    },
    setSwitchedConfig() {
      snapshot = {
        ...snapshot,
        hash: "switched",
        sourceConfig: {
          ...config,
          plugins: { ...config.plugins, slots: { memory: "knowledge" } },
        },
      };
    },
  };
}

it("retains a switch across handlers and reconciles a lost config receipt only for its requester", async () => {
  const fixture = await createFixture();
  const { config, createHandler } = fixture;
  let snapshot = fixture.snapshot;
  const initialSnapshot = snapshot;
  vi.mocked(readConfigFileSnapshotForWrite).mockImplementation(async () => ({
    snapshot,
    writeOptions: {},
  }));
  let invoke = createHandler();
  const prepared = await invoke({
    operation: "prepare",
    baseHash: "revision:before",
    agentId: "ember",
  });
  const id = prepared.intent!.id;
  const duplicate = await invoke({
    operation: "prepare",
    baseHash: "revision:before",
    agentId: "ember",
  });
  expect(duplicate.intent?.id).toBe(id);
  expect(patchGatewayConfig).not.toHaveBeenCalled();
  expect((await invoke({ operation: "apply", id })).intent).toMatchObject({ id, completed: [] });
  expect(patchGatewayConfig).toHaveBeenCalledOnce();
  expect((await invoke({ operation: "read" })).intent?.hash).toBeUndefined();
  snapshot = {
    ...snapshot,
    hash: "switched",
    sourceConfig: { ...config, plugins: { ...config.plugins, slots: { memory: "knowledge" } } },
  } as typeof snapshot;
  const [firstApplied, duplicateApplied] = await Promise.all([
    invoke({ operation: "apply", id }),
    invoke({ operation: "apply", id, reason: "config changed since last load" }),
  ]);
  expect(firstApplied.intent).toMatchObject({ id, hash: "revision:switched" });
  expect(duplicateApplied.intent).toMatchObject({ id, hash: "revision:switched" });
  expect((await invoke({ operation: "read" })).intent?.failure).toBeUndefined();
  invoke = createHandler();
  expect((await invoke({ operation: "read" })).intent?.id).toBe(id);
  expect((await invoke({ operation: "read" }, "requester-b")).intent).toBeNull();
  await expect(invoke({ operation: "apply", id }, "requester-b")).rejects.toThrow(
    "no longer pending",
  );
  expect((await invoke({ operation: "apply", id })).intent?.hash).toBe("revision:switched");
  await invoke({
    operation: "plan",
    id,
    text: "Import original notes",
    displayName: "Memory import",
    sources: ["memory-md"],
  });
  await invoke({ operation: "advance", id, agentId: "ember" });
  invoke = createHandler();
  expect((await invoke({ operation: "read" })).intent?.completed).toEqual(["ember"]);
  admission.current = false;
  await expect(invoke({ operation: "advance", id, agentId: "birch" })).rejects.toThrow(
    "authority ended",
  );
  admission.current = true;
  expect((await invoke({ operation: "read" })).intent?.completed).toEqual(["ember"]);
  await invoke({ operation: "failed", id, reason: "Stopped" });
  await expect(invoke({ operation: "advance", id, agentId: "birch" })).rejects.toThrow(
    "has stopped",
  );
  await invoke({ operation: "finish", id });
  expect((await invoke({ operation: "read" })).intent).toBeNull();
  snapshot = initialSnapshot;
  const retry = (
    await invoke({
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    })
  ).intent!;
  expect(retry.id).not.toBe(id);
  expect(retry.completed).toEqual(["ember"]);
  expect(retry.failure).toBeUndefined();
  expect(retry.hash).toBeUndefined();
  snapshot = {
    ...snapshot,
    hash: "switched",
    sourceConfig: { ...config, plugins: { ...config.plugins, slots: { memory: "knowledge" } } },
  };
  await invoke({ operation: "apply", id: retry.id, hash: "revision:switched" });
  const planned = await invoke({
    operation: "plan",
    id: retry.id,
    text: "New generated defaults",
    displayName: "Memory import",
    sources: ["daily-notes"],
  });
  expect(planned.intent?.plan).toEqual({
    text: "Import original notes",
    displayName: "Memory import",
    sources: ["memory-md"],
  });
  expect(planned.intent?.completed).toEqual(["ember"]);
  await invoke({ operation: "failed", id: retry.id, reason: "Stopped" });
  await invoke({ operation: "finish", id: retry.id });
  for (const acknowledged of [false, true]) {
    snapshot = initialSnapshot;
    const next = await invoke({
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    });
    snapshot = {
      ...snapshot,
      hash: "switched",
      sourceConfig: { ...config, plugins: { ...config.plugins, slots: { memory: "knowledge" } } },
    };
    if (acknowledged) {
      await invoke({ operation: "apply", id: next.intent!.id, hash: "revision:switched" });
    }
    snapshot = {
      ...snapshot,
      hash: "changed",
      sourceConfig: {
        ...snapshot.sourceConfig,
        agents: {
          entries: { ...config.agents.entries, ember: { workspace: "/workspace/changed" } },
        },
        gateway: { auth: { token: "synthetic-changed-secret" } },
      },
    };
    const blocked = await invoke({
      operation: "apply",
      id: next.intent!.id,
      ...(acknowledged ? { hash: "revision:changed" } : {}),
    });
    expect(blocked.intent?.failure).toContain("newer settings were left unchanged");
    expect(blocked.intent?.hash).toBe(acknowledged ? "revision:switched" : undefined);

    await invoke({ operation: "finish", id: next.intent!.id });
    expect((await invoke({ operation: "read" })).intent).toBeNull();
  }
  snapshot = initialSnapshot;
  const other = await invoke(
    {
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    },
    "requester-b",
  );
  expect(other.intent?.completed).toEqual([]);
  expect(other.intent?.plan).toBeUndefined();
});

it.each([
  ["failed", "could not be applied"],
  ["stopped", "was stopped"],
  ["superseded", "newer settings were left unchanged"],
  ["applied", undefined],
  ["restart-pending", undefined],
  ["applied-restart-required", undefined],
  ["unclaimed", undefined],
  [{ status: "deferred", reason: "Busy", appliesWhen: "When idle" }, undefined],
  [undefined, undefined],
] satisfies [RuntimeConfigWriteApplicationStatus | undefined, string | undefined][])(
  "persists typed application %j without replaying the initial write",
  async (application, failure) => {
    const fixture = await createFixture();
    vi.mocked(patchGatewayConfig).mockImplementationOnce(async (request, patch) => {
      expect(request.params.operation).toBe("apply");
      expect(patch?.params).toEqual({
        baseHash: "revision:before",
        raw: JSON.stringify({ plugins: { slots: { memory: "knowledge" } } }),
      });
      fixture.snapshot = {
        ...fixture.snapshot,
        hash: "switched",
        sourceConfig: {
          ...fixture.config,
          plugins: { ...fixture.config.plugins, slots: { memory: "knowledge" } },
        },
      };
      await patch!.onCommitted({ hash: "revision:switched", application });
    });
    let invoke = fixture.createHandler();
    const prepared = await invoke({
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    });
    expect(prepared.intent?.hash).toBeUndefined();
    expect(patchGatewayConfig).not.toHaveBeenCalled();
    const applied = await invoke({ operation: "apply", id: prepared.intent!.id });
    expect(applied.intent?.hash).toBe("revision:switched");
    if (failure) {
      expect(applied.intent?.failure).toContain(failure);
    } else {
      expect(applied.intent?.failure).toBeUndefined();
    }
    invoke = fixture.createHandler();
    expect((await invoke({ operation: "read" })).intent).toEqual(applied.intent);
    expect((await invoke({ operation: "apply", id: prepared.intent!.id })).intent).toEqual(
      applied.intent,
    );
    expect(patchGatewayConfig).toHaveBeenCalledOnce();
    expect(fixture.snapshot.sourceConfig.plugins?.allow).toEqual(["knowledge"]);
  },
);

it("applies a prepared intent after reopening at the unchanged base without an earlier write", async () => {
  const fixture = await createFixture();
  let invoke = fixture.createHandler();
  const prepared = await invoke({
    operation: "prepare",
    baseHash: "revision:before",
    agentId: "ember",
  });
  expect(patchGatewayConfig).not.toHaveBeenCalled();
  expect(fixture.snapshot.hash).toBe("before");
  resetPluginStateStoreForTests();
  invoke = fixture.createHandler();
  expect((await invoke({ operation: "read" })).intent).toEqual(prepared.intent);
  vi.mocked(patchGatewayConfig).mockImplementationOnce(async (_request, patch) => {
    expect(patch?.params.baseHash).toBe("revision:before");
    fixture.setSwitchedConfig();
    await patch!.onCommitted({ hash: "revision:switched", application: "applied" });
  });
  const applied = await invoke({ operation: "apply", id: prepared.intent!.id });
  expect(applied.intent).toMatchObject({ id: prepared.intent!.id, hash: "revision:switched" });
  expect(applied.intent?.failure).toBeUndefined();
  expect((await invoke({ operation: "read" })).intent).toEqual(applied.intent);
  expect(patchGatewayConfig).toHaveBeenCalledOnce();
});

it.each(["unchanged", "committed", "unverifiable"] as const)(
  "reconciles a lost completion before any further write (%s config)",
  async (state) => {
    const fixture = await createFixture();
    let effects = 0;
    vi.mocked(patchGatewayConfig)
      .mockImplementationOnce(async () => {
        if (state === "committed") {
          fixture.setSwitchedConfig();
          effects++;
        }
        throw new Error("Lost completion");
      })
      .mockImplementationOnce(async (_request, patch) => {
        expect(state).toBe("unchanged");
        expect(patch?.params.baseHash).toBe("revision:before");
        expect(fixture.snapshot.hash).toBe("before");
        fixture.setSwitchedConfig();
        effects++;
        await patch!.onCommitted({ hash: "revision:switched", application: "applied" });
      });
    let invoke = fixture.createHandler();
    const prepared = await invoke({
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    });
    const unknown = await invoke({ operation: "apply", id: prepared.intent!.id });
    expect(unknown.intent?.hash).toBeUndefined();
    expect(unknown.intent?.failure).toBeUndefined();
    expect(patchGatewayConfig).toHaveBeenCalledOnce();
    if (state === "unverifiable") {
      fixture.snapshot = { ...fixture.snapshot, hash: undefined };
    }
    resetPluginStateStoreForTests();
    invoke = fixture.createHandler();
    const pending = (await invoke({ operation: "read" })).intent!;
    expect(pending.hash).toBeUndefined();
    expect(pending.failure).toBeUndefined();
    await invoke({ operation: "prepare", baseHash: "revision:before", agentId: "ember" });
    expect(patchGatewayConfig).toHaveBeenCalledOnce();
    const reconciled = await invoke({ operation: "apply", id: pending.id });
    expect(reconciled.intent?.hash).toBe(
      state === "unverifiable" ? undefined : "revision:switched",
    );
    expect(reconciled.intent?.failure).toBeUndefined();
    expect((await invoke({ operation: "read" })).intent).toEqual(reconciled.intent);
    expect(patchGatewayConfig).toHaveBeenCalledTimes(state === "unchanged" ? 2 : 1);
    expect(effects).toBe(state === "unverifiable" ? 0 : 1);
  },
);

it.each([false, true])(
  "reconciles concurrent apply's stale-base rejection without failing the accepted write (receipt=%s)",
  async (acknowledged) => {
    const fixture = await createFixture();
    const invoke = fixture.createHandler();
    const prepared = await invoke({
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    });
    const firstEntered = createDeferredCore();
    const secondEntered = createDeferredCore();
    const committed = createDeferredCore();
    vi.mocked(patchGatewayConfig)
      .mockImplementationOnce(async (_request, patch) => {
        firstEntered.resolve();
        await secondEntered.promise;
        fixture.setSwitchedConfig();
        if (acknowledged) {
          await patch!.onCommitted({ hash: "revision:switched", application: "applied" });
        }
        committed.resolve();
        if (!acknowledged) {
          throw new Error("Lost completion");
        }
      })
      .mockImplementationOnce(async (_request, patch) => {
        secondEntered.resolve();
        await committed.promise;
        patch!.respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "config changed since last load"),
        );
      });
    const first = invoke({ operation: "apply", id: prepared.intent!.id });
    await firstEntered.promise;
    const second = invoke({ operation: "apply", id: prepared.intent!.id });
    const [accepted, reconciled] = await Promise.all([first, second]);
    if (acknowledged) {
      expect(accepted.intent?.hash).toBe("revision:switched");
    }
    expect(accepted.intent?.failure).toBeUndefined();
    expect(reconciled.intent?.hash).toBe("revision:switched");
    expect(reconciled.intent?.failure).toBeUndefined();
    expect((await fixture.createHandler()({ operation: "read" })).intent).toEqual(
      reconciled.intent,
    );
    expect(patchGatewayConfig).toHaveBeenCalledTimes(2);
    expect(fixture.snapshot.hash).toBe("switched");
  },
);

it("rechecks committed config after rejection settlement conflicts with accepted progress", async () => {
  const fixture = await createFixture();
  const invoke = fixture.createHandler();
  const prepared = await invoke({
    operation: "prepare",
    baseHash: "revision:before",
    agentId: "ember",
  });
  const id = prepared.intent!.id;
  vi.mocked(patchGatewayConfig)
    .mockImplementationOnce(async (_request, patch) => {
      admission.beforeCompare = async () => {
        await invoke({ operation: "apply", id });
        await invoke({
          operation: "plan",
          id,
          text: "Original plan",
          displayName: "Import",
          sources: ["memory-md"],
        });
        await invoke({ operation: "advance", id, agentId: "ember" });
      };
      patch!.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Write rejected"));
    })
    .mockImplementationOnce(async (_request, patch) => {
      fixture.setSwitchedConfig();
      await patch!.onCommitted({ hash: "revision:switched", application: "applied" });
    });
  const { intent } = await invoke({ operation: "apply", id });
  expect(intent).toMatchObject({
    id,
    hash: "revision:switched",
    completed: ["ember"],
    plan: { text: "Original plan", displayName: "Import", sources: ["memory-md"] },
  });
  expect(intent?.failure).toBeUndefined();
  expect((await invoke({ operation: "read" })).intent).toEqual(intent);
  expect(patchGatewayConfig).toHaveBeenCalledTimes(2);
});

it.each(["unchanged", "newer", "unverifiable"] as const)(
  "settles a rejected write only against confirmed current config (%s)",
  async (state) => {
    const fixture = await createFixture();
    const invoke = fixture.createHandler();
    const prepared = await invoke({
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    });
    vi.mocked(patchGatewayConfig).mockImplementationOnce(async (_request, patch) => {
      if (state === "newer") {
        fixture.snapshot = {
          ...fixture.snapshot,
          hash: "newer",
          sourceConfig: { ...fixture.config, gateway: { port: 19321 } },
        };
      } else if (state === "unverifiable") {
        fixture.snapshot = { ...fixture.snapshot, hash: undefined };
      }
      patch!.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Write rejected"));
    });
    const { intent } = await invoke({ operation: "apply", id: prepared.intent!.id });
    expect(intent?.hash).toBeUndefined();
    if (state === "unverifiable") {
      expect(intent?.failure).toBeUndefined();
    } else {
      expect(intent?.failure).toContain(
        state === "unchanged" ? "could not be applied" : "newer settings were left unchanged",
      );
    }
    expect((await fixture.createHandler()({ operation: "read" })).intent).toEqual(intent);
    const config = fixture.snapshot;
    expect((await invoke({ operation: "apply", id: prepared.intent!.id })).intent).toEqual(intent);
    expect(fixture.snapshot).toBe(config);
    expect(patchGatewayConfig).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  "retains concurrent progress and Stop while the typed outcome settles (stop=%s)",
  async (stop) => {
    const fixture = await createFixture();
    const invoke = fixture.createHandler();
    vi.mocked(patchGatewayConfig).mockImplementationOnce(async (_request, patch) => {
      const id = (await invoke({ operation: "read" })).intent!.id;
      fixture.snapshot = {
        ...fixture.snapshot,
        hash: "switched",
        sourceConfig: {
          ...fixture.config,
          plugins: { ...fixture.config.plugins, slots: { memory: "knowledge" } },
        },
      };
      await invoke({ operation: "apply", id });
      await invoke({
        operation: "plan",
        id,
        text: "Original plan",
        displayName: "Import",
        sources: ["memory-md"],
      });
      await invoke({ operation: "advance", id, agentId: "ember" });
      admission.beforeCompare = async () => {
        await invoke({ operation: "advance", id, agentId: "birch" });
        if (stop) {
          await invoke({ operation: "failed", id, reason: "Stopped" });
        }
      };
      await patch!.onCommitted({ hash: "revision:switched", application: "failed" });
    });
    const prepared = await invoke({
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    });
    const { intent } = await invoke({ operation: "apply", id: prepared.intent!.id });
    expect(intent?.completed).toEqual(["ember", "birch"]);
    expect(intent?.plan).toEqual({
      text: "Original plan",
      displayName: "Import",
      sources: ["memory-md"],
    });
    expect(intent?.failure).toBe(stop ? "Stopped" : "The Knowledge settings could not be applied.");
    await expect(
      invoke({ operation: "advance", id: intent!.id, agentId: "birch" }),
    ).rejects.toThrow("has stopped");
    await invoke({ operation: "finish", id: intent!.id });
    expect((await fixture.createHandler()({ operation: "read" })).intent).toBeNull();
  },
);

it.each(["stopped", "revoked"] as const)(
  "does not resume a prepared write after it is %s",
  async (state) => {
    const fixture = await createFixture();
    const invoke = fixture.createHandler();
    const { intent } = await invoke({
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    });
    if (state === "stopped") {
      await invoke({ operation: "failed", id: intent!.id, reason: "Stopped" });
      expect((await invoke({ operation: "apply", id: intent!.id })).intent?.failure).toBe(
        "Stopped",
      );
    } else {
      admission.current = false;
      await expect(invoke({ operation: "apply", id: intent!.id })).rejects.toThrow(
        "authority ended",
      );
    }
    expect(patchGatewayConfig).not.toHaveBeenCalled();
    expect(fixture.snapshot.hash).toBe("before");
  },
);

it("charges only actual slot write attempts to the existing config.patch budget", async () => {
  const fixture = await createFixture();
  const initialSnapshot = fixture.snapshot;
  const invoke = fixture.createHandler();
  const { intent } = await invoke({
    operation: "prepare",
    baseHash: "revision:before",
    agentId: "ember",
  });
  expect(patchGatewayConfig).not.toHaveBeenCalled();
  vi.mocked(patchGatewayConfig).mockImplementationOnce(async (_request, patch) => {
    fixture.setSwitchedConfig();
    await patch!.onCommitted({ hash: "revision:switched", application: "applied" });
  });
  await invoke({ operation: "apply", id: intent!.id });
  const request = vi.mocked(patchGatewayConfig).mock.calls[0]![0];
  for (let index = 0; index < CONTROL_PLANE_RATE_LIMIT_MAX_REQUESTS; index++) {
    await invoke({ operation: "read" });
    await invoke({ operation: "apply", id: intent!.id });
  }
  for (let index = 1; index < CONTROL_PLANE_RATE_LIMIT_MAX_REQUESTS; index++) {
    expect(
      consumeControlPlaneWriteBudget({ client: request.client, method: "config.patch" }).allowed,
    ).toBe(true);
  }
  await invoke({ operation: "failed", id: intent!.id, reason: "Stopped" });
  await invoke({ operation: "finish", id: intent!.id });
  fixture.snapshot = initialSnapshot;
  const retry = await invoke({
    operation: "prepare",
    baseHash: "revision:before",
    agentId: "ember",
  });
  expect(retry.intent?.hash).toBeUndefined();
  await expect(invoke({ operation: "apply", id: retry.intent!.id })).rejects.toThrow(
    "rate limit exceeded for config.patch",
  );
  expect(patchGatewayConfig).toHaveBeenCalledOnce();
  expect((await invoke({ operation: "read" })).intent).toEqual(retry.intent);
  expect(fixture.snapshot).toBe(initialSnapshot);
});
