import { listDirectoryTreeStrict } from "openclaw/plugin-sdk/file-access-runtime";
import { installDiscordIngressTestRuntime } from "../test-support/ingress-runtime.js";
import {
  preflightDiscordMessageMock,
  processDiscordMessageMock,
} from "./message-handler.module-test-helpers.js";

installDiscordIngressTestRuntime();
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { APIMessage } from "discord-api-types/v10";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { ChannelIngressQueue } from "openclaw/plugin-sdk/channel-outbound";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createMockPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAsyncGate } from "../../../test-support/async-gate.test-support.js";
import * as ingressRuntime from "./ingress.js";
import type { DiscordIngressLifecycle } from "./ingress.js";
const createDiscordIngressMonitor = ingressRuntime.createDiscordIngressMonitor;
import { createDiscordMessageHandler } from "./message-handler.js";
import { createBaseDiscordMessageContext } from "./message-handler.test-harness.js";
import { createDiscordHandlerParams } from "./message-handler.test-helpers.js";

type DiscordIngressPayload = {
  version: 1;
  receivedAt: number;
  rawMessage: APIMessage;
};

function createRawMessage(id: string, channelId = "channel-1"): APIMessage {
  return {
    id,
    channel_id: channelId,
    content: "hello",
    author: { id: "user-1", username: "alice", discriminator: "0", avatar: null },
  } as unknown as APIMessage;
}

function payloadFor(rawMessage: APIMessage): DiscordIngressPayload {
  return { version: 1, receivedAt: Date.now(), rawMessage };
}

function installIngressTransform(handler: (...args: unknown[]) => unknown) {
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "before_channel_ingress", handler }]),
  );
}

let stateDir: string;
let queue: ChannelIngressQueue<DiscordIngressPayload>;
const monitors = new Set<ReturnType<typeof createDiscordIngressMonitor>>();
beforeEach(async () => {
  stateDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-discord-ingress-")),
  );
  queue = createChannelIngressQueueForTests({
    channelId: "discord",
    accountId: "default",
    stateDir,
  });
});
afterEach(async () => {
  const errors: unknown[] = [];
  const stopped = await Promise.allSettled(
    Array.from(monitors, async (monitor) => {
      await monitor.stop();
    }),
  );
  errors.push(
    ...stopped.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
  );
  monitors.clear();
  try {
    resetGlobalHookRunner();
  } catch (error) {
    errors.push(error);
  }
  try {
    await sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync(
      path.join(stateDir, "state", "openclaw.sqlite"),
    );
    await fs.rm(stateDir, { recursive: true, force: true });
  } catch (error) {
    errors.push(error);
  }
  try {
    vi.restoreAllMocks();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Discord ingress fixture cleanup failed");
  }
});

function createPausedMonitor(
  dispatch: Parameters<typeof createDiscordIngressMonitor>[0]["dispatch"],
  ingressQueue = queue,
  onDeadLetter?: Parameters<typeof createDiscordIngressMonitor>[0]["onDeadLetter"],
  abortSignal?: AbortSignal,
) {
  const monitor = createDiscordIngressMonitor({
    accountId: "default",
    client: {} as never,
    runtime: { error: vi.fn(), log: vi.fn() },
    queue: ingressQueue,
    abortSignal,
    dispatch,
    onDeadLetter,
  });
  monitors.add(monitor);
  return monitor;
}
function createMonitor(...args: Parameters<typeof createPausedMonitor>) {
  const monitor = createPausedMonitor(...args);
  monitor.start();
  return monitor;
}

describe("Discord durable ingress", () => {
  it.each(["queue-cap-old", "queue-cap-new"] as const)(
    "does not post a repeated-failure notice for %s",
    async (reason) => {
      const onDeadLetter = vi.fn();
      const settled = createDeferred<void>();
      const monitor = createMonitor(
        async (_event, lifecycle) => {
          await lifecycle.onDropped?.(reason);
          settled.resolve();
          return { kind: "deferred" };
        },
        queue,
        onDeadLetter,
      );
      await monitor.accept(createRawMessage("policy-drop"));
      await settled.promise;
      expect(onDeadLetter).not.toHaveBeenCalled();
      expect(await queue.listFailed?.()).toMatchObject([{ id: "policy-drop", reason }]);
    },
  );
  it("refuses new ingress after the account aborts", async () => {
    const controller = new AbortController();
    const dispatch = vi.fn();
    const monitor = createMonitor(dispatch, queue, undefined, controller.signal);
    controller.abort();
    await expect(monitor.accept(createRawMessage("aborted"))).rejects.toThrow("stopped");
    expect(await queue.listPending()).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("stores only the awaited ingress transform, before any message dispatch", async () => {
    const raw = {
      ...createRawMessage("privacy-event"),
      content: "PRIVATE_PAYLOAD_SENTINEL",
      attachments: [{ id: "upload", url: "https://example.invalid/private-upload" }],
    } as unknown as APIMessage;
    const preparation = createAsyncGate();
    const policyOrder: string[] = [];
    installIngressTransform(async (input) => {
      const message = (input as { event: APIMessage }).event;
      policyOrder.push(message.id);
      if (message.id === raw.id) {
        await preparation.wait();
      }
      return { event: { ...message, content: "[redacted]", attachments: [] } };
    });
    const dispatch = vi.fn();
    const monitor = createPausedMonitor(dispatch);
    const admission = monitor.accept(raw);
    let follower: Promise<void> | undefined;
    try {
      await Promise.race([preparation.entered, admission]);
      follower = monitor.accept({ ...raw, id: "privacy-follower" });
      expect(policyOrder).toEqual([raw.id]);
      expect(await queue.listPending()).toEqual([]);
      preparation.release();
      await Promise.all([admission, follower]);
      expect(policyOrder).toEqual([raw.id, "privacy-follower"]);
      const pending = await queue.listPending();
      expect(pending).toMatchObject([
        {
          id: raw.id,
          laneKey: "channel:channel-1",
          payload: { rawMessage: { content: "[redacted]", attachments: [] } },
        },
        {
          id: "privacy-follower",
          payload: { rawMessage: { content: "[redacted]", attachments: [] } },
        },
      ]);
      expect(JSON.stringify(pending)).not.toContain("PRIVATE_PAYLOAD_SENTINEL");
      expect(JSON.stringify(pending)).not.toContain("private-upload");
      for (const entry of (await listDirectoryTreeStrict(stateDir)).map(
        (walkEntry) => walkEntry.dirent,
      )) {
        if (entry.isFile()) {
          const bytes = await fs.readFile(path.join(entry.parentPath, entry.name));
          expect(bytes.includes(Buffer.from("PRIVATE_PAYLOAD_SENTINEL"))).toBe(false);
          expect(bytes.includes(Buffer.from("private-upload"))).toBe(false);
        }
      }
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      preparation.release();
      await Promise.all([admission, follower]);
    }
  });

  it("rejects an ingress policy failure without storing its raw payload or error", async () => {
    installIngressTransform(() => {
      throw new Error("PRIVATE_SCOPE_LOOKUP_SENTINEL");
    });
    const monitor = createPausedMonitor(vi.fn());
    await expect(monitor.accept(createRawMessage("denied"))).rejects.toThrow(
      "Channel ingress transform failed",
    );
    expect(await queue.listPending()).toEqual([]);
  });

  it.each(["id", "channel_id"] as const)(
    "rejects missing or transformed provider %s before durable allocation",
    async (field) => {
      const raw = createRawMessage("identity-event");
      const dispatch = vi.fn();
      const monitor = createMonitor(dispatch);
      await expect(monitor.accept({ ...raw, [field]: undefined } as never)).rejects.toThrow(
        field === "id" ? "snowflake" : "channel_id",
      );
      installIngressTransform(() => ({ event: { ...raw, [field]: "changed" } }));
      await expect(monitor.accept(raw)).rejects.toThrow("changed event identity or lane");
      expect(await queue.listPending()).toEqual([]);
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it("admits a same-channel correction while an earlier claim is deferred and a run is active", async () => {
    const activeStarted = createDeferred<void>();
    const finishActive = createDeferred<void>();
    const deferredStarted = createDeferred<DiscordIngressLifecycle>();
    const markerAdopted = createDeferred<void>();
    const processed: string[] = [];
    const complete = vi.spyOn(queue, "complete");
    const params = createDiscordHandlerParams();
    const baseContext = await createBaseDiscordMessageContext(
      { threadBindings: params.threadBindings },
      { storePath: path.join(stateDir, "sessions.json") },
    );
    preflightDiscordMessageMock.mockImplementation(async (input) => ({
      ...baseContext,
      data: input.data,
      message: input.data.message,
      turnAdoptionLifecycle: input.turnAdoptionLifecycle,
      abortSignal: input.abortSignal,
    }));
    processDiscordMessageMock.mockImplementation(async (ctx) => {
      const lifecycle = ctx.turnAdoptionLifecycle;
      if (!lifecycle) {
        throw new Error("Expected a durable Discord lifecycle");
      }
      processed.push(ctx.message.id);
      if (ctx.message.id === "1007") {
        lifecycle.onDeferred();
        deferredStarted.resolve(lifecycle);
        return;
      }
      await lifecycle.onAdopted();
      if (ctx.message.id === "1006") {
        activeStarted.resolve();
        await finishActive.promise;
      } else if (ctx.message.id === "1009") {
        markerAdopted.resolve();
      }
    });
    vi.spyOn(ingressRuntime, "createDiscordIngressMonitor").mockImplementation((monitorParams) =>
      createDiscordIngressMonitor({ ...monitorParams, queue }),
    );
    const handler = createDiscordMessageHandler({
      ...params,
      client: {} as never,
    });
    try {
      await handler(createRawMessage("1006"), {} as never);
      await activeStarted.promise;
      await handler(createRawMessage("1007"), {} as never);
      const deferredLifecycle = await deferredStarted.promise;
      const [deferredClaim] = await queue.listClaims();
      expect(deferredClaim?.id).toBe("1007");

      await handler(createRawMessage("1008"), {} as never);
      await handler(createRawMessage("1009", "channel-2"), {} as never);
      await markerAdopted.promise;
      expect(processed).toEqual(["1006", "1007", "1008", "1009"]);
      expect(await queue.listClaims()).toMatchObject([
        {
          id: "1007",
          claim: {
            token: deferredClaim?.claim.token,
            ownerId: deferredClaim?.claim.ownerId,
          },
        },
      ]);

      await deferredLifecycle.onAdopted();
      expect(await queue.listClaims()).toEqual([]);
      await expect(
        queue.enqueue("1007", payloadFor(createRawMessage("1007"))),
      ).resolves.toMatchObject({ kind: "completed" });
      expect(
        complete.mock.calls.filter(
          ([claim]) => (typeof claim === "string" ? claim : claim.id) === "1007",
        ),
      ).toHaveLength(1);
    } finally {
      finishActive.resolve();
      await handler.deactivate();
    }
  });

  it("does not normalize or dispatch before the durable append completes", async () => {
    const appendGate = createAsyncGate();
    const gateAppend = vi.fn(appendGate.wait);
    const enqueueAndClaim = queue.enqueueAndClaim?.bind(queue);
    const gatedQueue: ChannelIngressQueue<DiscordIngressPayload> = {
      ...queue,
      enqueue: async (...args) => {
        await gateAppend();
        return await queue.enqueue(...args);
      },
      enqueueAndClaim:
        enqueueAndClaim &&
        (async (...args) => {
          await gateAppend();
          return await enqueueAndClaim(...args);
        }),
    };
    const dispatch = vi.fn(async (_event, lifecycle: DiscordIngressLifecycle) => {
      await lifecycle.onAdopted();
    });
    const monitor = createMonitor(dispatch, gatedQueue);
    const accepted = monitor.accept(createRawMessage("1001"));
    try {
      await Promise.race([appendGate.entered, accepted]);
      expect(gateAppend).toHaveBeenCalledTimes(1);

      expect(dispatch).not.toHaveBeenCalled();

      appendGate.release();
      await accepted;
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    } finally {
      appendGate.release();
      await accepted;
    }
  });

  it.each(["current", "replacement"] as const)(
    "deduplicates concurrent delivery and completed redelivery on a %s monitor",
    async (owner) => {
      const started = createDeferred<DiscordIngressLifecycle>();
      const dispatch = vi.fn(async (_event, lifecycle: DiscordIngressLifecycle) => {
        started.resolve(lifecycle);
        return { kind: "deferred" as const };
      });
      let monitor = createMonitor(dispatch);
      const rawMessage = createRawMessage("1002");
      await Promise.all([monitor.accept(rawMessage), monitor.accept(rawMessage)]);
      const lifecycle = await started.promise;
      const recovered = createDeferred<void>();
      const recoveredDispatch = vi.fn(async (_event, next: DiscordIngressLifecycle) => {
        await next.onAdopted();
        recovered.resolve();
      });
      if (owner === "replacement") {
        await monitor.stop();
        monitor = createMonitor(recoveredDispatch);
        await recovered.promise;
      } else {
        await lifecycle.onAdopted();
      }
      expect(await queue.enqueue("1002", payloadFor(rawMessage))).toMatchObject({
        kind: "completed",
      });
      await monitor.accept(rawMessage);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(recoveredDispatch).toHaveBeenCalledTimes(owner === "replacement" ? 1 : 0);
    },
  );
});

describe("Discord ingress fixture cleanup", () => {
  type Observation = {
    root: string;
    databasePath: string;
    bodyReached: boolean;
    deliberateFailureReached: boolean;
    databaseCreated: boolean;
    monitorStopped: boolean;
    closedDatabasePaths: string[];
    removalsAfterClose: boolean[];
  };
  const observations: Observation[] = [];
  const originalClose = sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync;
  const originalRemove = fs.rm;
  let current: Observation;

  beforeEach(() => {
    const entry: Observation = {
      root: stateDir,
      databasePath: path.join(stateDir, "state", "openclaw.sqlite"),
      bodyReached: false,
      deliberateFailureReached: false,
      databaseCreated: false,
      monitorStopped: false,
      closedDatabasePaths: [],
      removalsAfterClose: [],
    };
    observations.push(entry);
    current = entry;
    vi.spyOn(sqliteRuntimeTesting, "closeOpenClawStateDatabaseByPathAsync").mockImplementation(
      async (...args) => {
        const closed = await originalClose(...args);
        if (args[0] === entry.databasePath) {
          entry.closedDatabasePaths.push(args[0]);
        }
        return closed;
      },
    );
    vi.spyOn(fs, "rm").mockImplementation(async (...args) => {
      const owned = args[0] === entry.root;
      const databaseClosed = entry.closedDatabasePaths.includes(entry.databasePath);
      const result = await originalRemove(...args);
      if (owned) {
        entry.removalsAfterClose.push(databaseClosed);
      }
      return result;
    });
  });

  async function exerciseFixture(fail: boolean) {
    const entry = current;
    const delivered = createDeferred<void>();
    const monitor = createMonitor(async (_event, lifecycle) => {
      await lifecycle.onAdopted();
      delivered.resolve();
    });
    const stop = monitor.stop;
    monitor.stop = async () => {
      await stop();
      entry.monitorStopped = true;
    };
    await monitor.accept(createRawMessage(fail ? "cleanup-failure" : "cleanup-success"));
    await delivered.promise;
    entry.databaseCreated = (await fs.stat(entry.databasePath)).isFile();
    entry.bodyReached = true;
    if (fail) {
      entry.deliberateFailureReached = true;
      throw new Error("expected fixture body failure");
    }
  }

  it("closes its database before removing a successful fixture", async () => {
    await exerciseFixture(false);
  });

  it.fails("closes its database before removing a failed fixture", async () => {
    await exerciseFixture(true);
  });

  afterAll(async () => {
    const errors: unknown[] = [];
    try {
      expect(observations).toHaveLength(2);
      expect(new Set(observations.map((entry) => entry.root)).size).toBe(2);
      expect(observations.filter((entry) => entry.deliberateFailureReached)).toHaveLength(1);
      for (const entry of observations) {
        expect(entry.bodyReached).toBe(true);
        expect(entry.databaseCreated).toBe(true);
        expect(entry.monitorStopped).toBe(true);
      }
      for (const entry of observations) {
        expect(entry.removalsAfterClose).toEqual([true]);
        expect(entry.closedDatabasePaths).toEqual([entry.databasePath]);
        await expect(fs.stat(entry.root)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      vi.restoreAllMocks();
    } catch (error) {
      errors.push(error);
    }
    const cleanup = await Promise.allSettled(
      observations.map(async (entry) => {
        await originalClose(entry.databasePath);
        await originalRemove(entry.root, { recursive: true, force: true });
      }),
    );
    errors.push(
      ...cleanup.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
    );
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Discord ingress fixture verification failed");
    }
  });
});
