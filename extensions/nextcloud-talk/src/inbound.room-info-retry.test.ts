import fs from "node:fs/promises";
import path from "node:path";
import {
  createChannelIngressQueueForTests,
  observeChannelIngressQueueWrite,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import { createAccount as fixtureAccount } from "./inbound-media.test-fixtures.js";
import { handleNextcloudTalkInbound } from "./inbound.js";
import { throwFixtureErrors, withIngressFixture } from "./ingress.test-support.js";
import { setNextcloudTalkRuntime } from "./runtime.js";
import { createNextcloudTalkWebhookSpool } from "./webhook-spool.js";

type Queue = NonNullable<Parameters<typeof createNextcloudTalkWebhookSpool>[0]["queue"]>;
type Payload = Parameters<Queue["enqueue"]>[1];

type Spool = ReturnType<typeof createNextcloudTalkWebhookSpool>;
type Fixture = ReturnType<typeof createRuntime> & {
  stateDir: string;
  queue: Queue;
  spool: Spool;
  requests: string[];
};

function createRuntime() {
  const dispatches = vi.fn(async () => {});
  setNextcloudTalkRuntime({
    channel: {
      inbound: {
        ingress: createPluginRuntimeMock().channel.inbound.ingress,
        buildContext: (payload: unknown) => payload,
        dispatch: dispatches,
      },
      pairing: {
        readAllowFromStore: async () => [],
        upsertPairingRequest: async () => ({ code: "123456", created: true }),
      },
      commands: { shouldHandleTextCommands: () => false },
      text: { hasControlCommand: () => false },
      mentions: {
        buildMentionRegexes: () => [],
        matchesMentionPatterns: () => false,
      },
    },
  } as never);
  return { dispatches, runtime: createRuntimeSpies() };
}

function createAccount(baseUrl: string, allowPrivateNetwork = true) {
  return fixtureAccount({
    accountId: "proof",
    baseUrl,
    secret: "bot-secret",
    config: {
      apiUser: "bot",
      apiPassword: "secret",
      dmPolicy: "allowlist",
      allowFrom: ["user-1"],
      groupPolicy: "allowlist",
      groupAllowFrom: [],
      network: { dangerouslyAllowPrivateNetwork: allowPrivateNetwork },
    },
  });
}

function createRawWebhookEvent(roomToken: string): string {
  return JSON.stringify({
    type: "Create",
    actor: { type: "Person", id: "user-1", name: "Alice" },
    object: { type: "Note", id: "msg-proof", name: "hi", content: "hi", mediaType: "text/plain" },
    target: { type: "Collection", id: roomToken, name: "Direct room" },
  });
}

async function withSpool(
  mode: "retry" | "blocked" | "invalid",
  run: (fixture: Fixture) => Promise<void>,
) {
  const fixture = createRuntime();
  const requests: string[] = [];
  await withServer(
    (req, res) => {
      requests.push(req.url ?? "");
      if (requests.length === 1) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("temporary outage");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ocs: { data: { type: 1 } } }));
      }
    },
    async (baseUrl) =>
      withIngressFixture("openclaw-nextcloud-talk-room-info-", async ({ stateDir, spools }) => {
        const queue = createChannelIngressQueueForTests<Payload>({
          channelId: "nextcloud-talk",
          accountId: "proof",
          stateDir,
          now: () => Date.now(),
        });
        const spool = createNextcloudTalkWebhookSpool({
          accountId: "proof",
          queue,
          runtime: fixture.runtime,
          deliver: async (message, lifecycle) =>
            handleNextcloudTalkInbound({
              message,
              account: createAccount(
                mode === "invalid" ? "not-a-url" : baseUrl,
                mode !== "blocked",
              ),
              config: {
                channels: {
                  "nextcloud-talk":
                    mode === "invalid"
                      ? { rooms: { "room-invalid": { requireMention: false } } }
                      : {},
                },
              },
              runtime: fixture.runtime,
              turnAdoptionLifecycle: lifecycle,
            }),
          pollIntervalMs: 10,
          adoptionStallTimeoutMs: 5_000,
          legacyReplayStore: null,
        });
        spools.push(spool);
        await run({ ...fixture, stateDir, queue, spool, requests });
      }),
  );
}

afterEach(() => {
  const errors: unknown[] = [];
  try {
    vi.useRealTimers();
  } catch (error) {
    errors.push(error);
  }
  try {
    vi.restoreAllMocks();
  } catch (error) {
    errors.push(error);
  }
  throwFixtureErrors(errors);
});

describe("nextcloud-talk inbound room-kind lookup retry", () => {
  it("retries a failed room lookup in the same running spool and dispatches once", async () => {
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    await withSpool("retry", async ({ queue, spool, dispatches, requests }) => {
      const completed = observeChannelIngressQueueWrite(queue, "complete", "msg-proof");
      await spool.receive(createRawWebhookEvent("room-durable-direct"));
      await spool.waitForIdle();
      expect(await queue.listPending()).toEqual([
        expect.objectContaining({
          id: "msg-proof",
          attempts: 1,
          lastAttemptAt: clock,
          lastError: "Nextcloud Talk room lookup failed (503)",
        }),
      ]);
      expect(requests).toHaveLength(1);
      expect(dispatches).not.toHaveBeenCalled();
      expect(await queue.listClaims()).toEqual([]);

      clock += 999;
      await vi.advanceTimersByTimeAsync(10);
      await spool.waitForIdle();
      expect(requests).toHaveLength(1);
      expect(dispatches).not.toHaveBeenCalled();

      clock += 1;
      await vi.advanceTimersByTimeAsync(10);
      await expect(completed).resolves.toBe(true);
      await spool.waitForIdle();

      expect(dispatches).toHaveBeenCalledOnce();
      expect(requests).toHaveLength(2);
      expect(await queue.listClaims()).toEqual([]);
    });
  });

  it.each([
    ["blocked", 0],
    ["invalid", 1],
  ] as const)(
    "keeps %s on the fallback path instead of durable retry",
    async (mode, expectedDispatches) => {
      await withSpool(mode, async ({ queue, spool, dispatches, requests }) => {
        await spool.receive(createRawWebhookEvent(`room-${mode}`));
        await spool.waitForIdle();

        expect(dispatches).toHaveBeenCalledTimes(expectedDispatches);
        expect(requests).toEqual([]);
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        expect(await queue.listClaims()).toEqual([]);
      });
    },
  );
});

describe("Nextcloud room lookup fixture cleanup", () => {
  type Observation = {
    root: string;
    databasePath: string;
    bodyReached: boolean;
    deliberateFailureReached: boolean;
    databaseCreated: boolean;
    spoolStopped: boolean;
    closedDatabasePaths: string[];
    removalsAfterClose: boolean[];
  };
  const observations: Observation[] = [];
  const originalClose = sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync;
  const originalRemove = fs.rm;

  function observeFixture(root: string): Observation {
    const entry: Observation = {
      root,
      databasePath: path.join(root, "state", "openclaw.sqlite"),
      bodyReached: false,
      deliberateFailureReached: false,
      databaseCreated: false,
      spoolStopped: false,
      closedDatabasePaths: [],
      removalsAfterClose: [],
    };
    observations.push(entry);
    return entry;
  }

  beforeEach(() => {
    vi.spyOn(sqliteRuntimeTesting, "closeOpenClawStateDatabaseByPathAsync").mockImplementation(
      async (...args) => {
        const closed = await originalClose(...args);
        const entry = observations.find((observed) => observed.databasePath === args[0]);
        entry?.closedDatabasePaths.push(args[0]);
        return closed;
      },
    );
    vi.spyOn(fs, "rm").mockImplementation(async (...args) => {
      const entry = observations.find((observed) => observed.root === args[0]);
      const databaseClosed = entry?.closedDatabasePaths.includes(entry.databasePath) ?? false;
      const result = await originalRemove(...args);
      entry?.removalsAfterClose.push(databaseClosed);
      return result;
    });
  });

  async function exerciseFixture(fail: boolean) {
    const failure = new Error("expected fixture body failure");
    const task = withSpool("retry", async ({ stateDir, spool }) => {
      const entry = observeFixture(stateDir);
      const stop = spool.stop;
      spool.stop = async () => {
        await stop();
        entry.spoolStopped = true;
      };
      await spool.receive(createRawWebhookEvent("room-durable-direct"));
      await spool.waitForIdle();
      entry.databaseCreated = (await fs.stat(entry.databasePath)).isFile();
      entry.bodyReached = true;
      if (fail) {
        entry.deliberateFailureReached = true;
        throw failure;
      }
    });
    if (fail) {
      await expect(task).rejects.toBe(failure);
    } else {
      await task;
    }
  }

  it("closes its database before removing a successful fixture", async () => {
    await exerciseFixture(false);
  });

  it("closes its database before removing a failed fixture", async () => {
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
        expect(entry.spoolStopped).toBe(true);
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
      throw new AggregateError(errors, "Nextcloud room lookup fixture verification failed");
    }
  });
});
