import { buildMentionRegexes, matchesMentionPatterns } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useIngressFixtureCleanup } from "../../test-support/ingress-fixture-cleanup.test-support.js";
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
  const observeFixture = useIngressFixtureCleanup();

  async function exerciseFixture(fail: boolean) {
    const failure = new Error("expected fixture body failure");
    const task = withCaptionSpool("inspect {file}", async ({ directory, spool }) => {
      const entry = observeFixture(directory);
      const stop = spool.stop;
      spool.stop = async () => {
        await stop();
        entry.stopped();
      };
      await entry.finish(fail ? failure : undefined);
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
});
