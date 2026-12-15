import fs from "node:fs/promises";
import path from "node:path";
import { buildMentionRegexes, matchesMentionPatterns } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../runtime-api.js";
import { createAccount, createRuntimeEnv } from "./inbound-media.test-fixtures.js";
import { handleNextcloudTalkInbound } from "./inbound.js";
import { withIngressFixture } from "./ingress.test-support.js";
import { createFileSharedActivityBody } from "./monitor.test-fixtures.js";
import { setNextcloudTalkRuntime } from "./runtime.js";
import type { CoreConfig } from "./types.js";
import type { NextcloudTalkIngressPayload } from "./webhook-spool-state.js";
import { createNextcloudTalkWebhookSpool } from "./webhook-spool.js";

vi.mock("./room-info.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./room-info.js")>()),
  resolveNextcloudTalkRoomKind: vi.fn(async () => "group"),
}));

afterEach(() => vi.restoreAllMocks());

type CaptionFixture = {
  directory: string;
  core: ReturnType<typeof createPluginRuntimeMock>;
  runtime: ReturnType<typeof createRuntimeEnv>;
  spool: ReturnType<typeof createNextcloudTalkWebhookSpool>;
  deliver: ReturnType<
    typeof vi.fn<Parameters<typeof createNextcloudTalkWebhookSpool>[0]["deliver"]>
  >;
};

async function withCaptionSpool(caption: string, run: (fixture: CaptionFixture) => Promise<void>) {
  await withIngressFixture("nextcloud-mentions-", async ({ stateDir: directory, spools }) => {
    const core = createPluginRuntimeMock();
    core.channel.mentions.buildMentionRegexes = buildMentionRegexes;
    core.channel.mentions.matchesMentionPatterns = matchesMentionPatterns;
    setNextcloudTalkRuntime(core as unknown as PluginRuntime);
    const account = createAccount({
      baseUrl: "https://nextcloud.example",
      secret: "fixture",
      config: {
        groupPolicy: "open",
        mediaAllowFrom: [],
        rooms: { "redacted-room-token": { requireMention: true } },
      },
    });
    const config = {
      messages: { groupChat: { mentionPatterns: ["@bert\\b"] } },
      channels: { "nextcloud-talk": account.config },
    } as CoreConfig;
    const runtime = createRuntimeEnv();
    const queue = createChannelIngressQueueForTests<NextcloudTalkIngressPayload>({
      channelId: "nextcloud-talk",
      accountId: "default",
      stateDir: directory,
    });
    const deliver = vi.fn<Parameters<typeof createNextcloudTalkWebhookSpool>[0]["deliver"]>(
      (message, lifecycle) =>
        handleNextcloudTalkInbound({
          message,
          account,
          config,
          runtime,
          turnAdoptionLifecycle: lifecycle,
        }),
    );
    const spool = createNextcloudTalkWebhookSpool({
      accountId: "default",
      queue,
      deliver,
      runtime,
      legacyReplayStore: null,
      pollIntervalMs: 60_000,
    });
    spools.push(spool);
    const envelope = JSON.parse(createFileSharedActivityBody());
    const content = JSON.parse(envelope.object.content);
    content.message = caption;
    content.parameters["mention-user1"] = { type: "user", id: "bert", name: "bert" };
    content.parameters.actor.name = "bert";
    content.parameters.file.name = "bert.pdf";
    envelope.object.content = JSON.stringify(content);
    expect(await spool.receive(JSON.stringify(envelope))).toBe("accepted");
    await spool.waitForIdle();
    await run({ directory, core, runtime, spool, deliver });
  });
}

it.each([
  { caption: "{mention-user1} inspect {file}", mentioned: true },
  { caption: "@bert inspect {file}", mentioned: true },
  { caption: "inspect {file}", mentioned: false },
  { caption: "{file}", mentioned: false },
])(
  "gates durable caption $caption without treating file metadata as mentions",
  ({ caption, mentioned }) =>
    withCaptionSpool(caption, async ({ core, runtime, deliver }) => {
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(runtime.error).not.toHaveBeenCalled();
      expect(core.channel.inbound.dispatch).toHaveBeenCalledTimes(mentioned ? 1 : 0);
      expect(core.channel.media.saveRemoteMedia).not.toHaveBeenCalled();
      if (mentioned) {
        expect(vi.mocked(core.channel.inbound.buildContext).mock.calls[0]?.[0]).toMatchObject({
          access: { mentions: { wasMentioned: true } },
        });
      }
    }),
);

describe("Nextcloud caption fixture cleanup", () => {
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
    const task = withCaptionSpool("inspect {file}", async ({ directory, spool }) => {
      const entry = observeFixture(directory);
      const stop = spool.stop;
      spool.stop = async () => {
        await stop();
        entry.spoolStopped = true;
      };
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
      throw new AggregateError(errors, "Nextcloud caption fixture verification failed");
    }
  });
});
