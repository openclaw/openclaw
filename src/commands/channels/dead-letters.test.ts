import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createChannelIngressQueue } from "../../channels/message/ingress-queue.js";
import { getLoadedChannelPlugin } from "../../channels/plugins/index.js";
import { ExpectedCliError } from "../../cli/expected-cli-error.js";
import { resolveDiscoverableScopedChannelPluginIds } from "../../plugins/channel-plugin-ids.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { defaultRuntime } from "../../runtime.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { loadChannelSetupPluginRegistrySnapshotForChannel } from "../channel-setup/plugin-install.js";
import { createTestRuntime } from "../test-runtime-config-helpers.js";
import {
  channelsDeadLettersListCommand,
  channelsDeadLettersResubmitCommand,
} from "./dead-letters.js";

vi.mock("../../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/index.js")>()),
  getLoadedChannelPlugin: vi.fn(),
}));
vi.mock("../../plugins/channel-plugin-ids.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/channel-plugin-ids.js")>()),
  resolveDiscoverableScopedChannelPluginIds: vi.fn(() => []),
}));
vi.mock("../channel-setup/plugin-install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channel-setup/plugin-install.js")>()),
  loadChannelSetupPluginRegistrySnapshotForChannel: vi.fn(),
}));

const stateOptions = { layout: "state-only", prefix: "openclaw-channel-dead-letters-" } as const;

async function withFailedEvent(
  scope: { channelId: string; accountId?: string },
  run: (queue: ReturnType<typeof createChannelIngressQueue<{ text: string }>>) => Promise<void>,
): Promise<void> {
  await withOpenClawTestState(stateOptions, async () => {
    const queue = createChannelIngressQueue<{ text: string }>(scope);
    await queue.enqueue("event-1", { text: "recover me" });
    const claim = await queue.claim("event-1", { ownerId: "worker" });
    assert(claim, "Expected a claimed ingress event");
    await queue.fail(claim, { reason: "handler-error", failedAt: 20 });
    await run(queue);
  });
}

describe("channel dead-letter commands", () => {
  const runtime = createTestRuntime();
  beforeEach(() => {
    vi.mocked(getLoadedChannelPlugin).mockReset();
    vi.mocked(resolveDiscoverableScopedChannelPluginIds).mockReset().mockReturnValue([]);
    vi.mocked(loadChannelSetupPluginRegistrySnapshotForChannel).mockReset();
    runtime.log.mockClear();
    vi.spyOn(defaultRuntime, "log").mockImplementation(runtime.log);
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(["ops", undefined])("lists retained failures for account %s as JSON", async (account) => {
    await withFailedEvent({ channelId: "telegram", accountId: account }, async () => {
      await channelsDeadLettersListCommand({ channel: "telegram", account, json: true });
      expect(defaultRuntime.writeJson).toHaveBeenNthCalledWith(1, {
        channelId: "telegram",
        accountId: account ?? "default",
        deadLetters: [
          expect.objectContaining({
            id: "event-1",
            payload: { text: "recover me" },
            reason: "handler-error",
          }),
        ],
      });
    });
  });

  it("resubmits through the queue API and reports completed events as terminal", async () => {
    await withFailedEvent({ channelId: "line" }, async (queue) => {
      await channelsDeadLettersResubmitCommand("event-1", { channel: "line" });
      expect(runtime.log).toHaveBeenCalledWith(
        expect.stringContaining("within 5 minutes by default (longer if configured)"),
      );
      const replay = await queue.claimNext({ ownerId: "replay-worker" });
      expect(replay).toMatchObject({ id: "event-1", payload: { text: "recover me" } });
      assert(replay, "Expected a resubmitted ingress event");
      await queue.complete(replay, { completedAt: 40 });

      await expect(
        channelsDeadLettersResubmitCommand("event-1", { channel: "line" }),
      ).rejects.toThrow("is completed and cannot be resubmitted");
    });
  });

  it.each([
    ["msteams", "rawActivity"],
    ["mattermost", "rawEvent"],
  ])(
    "refreshes only the declared %s envelope receipt on resubmission",
    async (channelId, rawField) => {
      await withOpenClawTestState(stateOptions, async () => {
        const queue = createChannelIngressQueue({ channelId });
        const payload = {
          version: 1,
          receivedAt: 10,
          [rawField!]: '{"id":"ordinary","text":"hello"}',
        };
        await queue.enqueue("ordinary", payload, { receivedAt: 11, laneKey: "raw-lane" });
        await queue.fail("ordinary", { reason: "handler-error", failedAt: 20 });
        const clock = vi.spyOn(Date, "now").mockReturnValue(100);
        try {
          await channelsDeadLettersListCommand({ channel: channelId, json: true });
          expect(defaultRuntime.writeJson).toHaveBeenLastCalledWith({
            channelId,
            accountId: "default",
            deadLetters: [
              expect.objectContaining({ id: "ordinary", payload, laneKey: "raw-lane" }),
            ],
          });
          await channelsDeadLettersResubmitCommand("ordinary", { channel: channelId });
          expect(await queue.listPending()).toMatchObject([
            {
              id: "ordinary",
              receivedAt: 100,
              laneKey: "raw-lane",
              payload: { ...payload, receivedAt: 100 },
            },
          ]);
          const replay = await queue.claimNext({ ownerId: "recovered" });
          assert(replay);
          await queue.complete(replay);
          expect(await queue.enqueue("ordinary", payload)).toMatchObject({ kind: "completed" });
          expect(await queue.listPending()).toEqual([]);
          expect(await queue.listFailed?.()).toEqual([]);
        } finally {
          clock.mockRestore();
        }
      });
    },
  );

  it.each(["loaded", "installed-setup"] as const)(
    "refreshes the envelope from a %s plugin across the worker boundary",
    async (source) => {
      await withOpenClawTestState(stateOptions, async () => {
        const channelId = "external-ingress";
        const descriptor = new Proxy({ version: 1, rawField: "rawTransport" }, {});
        const plugin = {
          id: channelId,
          meta: {
            id: channelId,
            label: "External ingress",
            selectionLabel: "External ingress",
            docsPath: "/channels/external",
            blurb: "fixture",
          },
          capabilities: { chatTypes: ["direct" as const] },
          config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
          ingressReceiptTimeSource: descriptor,
        };
        const registry = createEmptyPluginRegistry();
        if (source === "loaded") {
          vi.mocked(getLoadedChannelPlugin).mockReturnValue(plugin);
        } else {
          vi.mocked(resolveDiscoverableScopedChannelPluginIds).mockReturnValue(["external-owner"]);
          registry.channelSetups.push({
            pluginId: "external-owner",
            plugin,
            source: "fixture",
            enabled: true,
          });
          vi.mocked(loadChannelSetupPluginRegistrySnapshotForChannel).mockResolvedValue(registry);
        }
        const queue = createChannelIngressQueue({ channelId });
        const payload = { version: 1, receivedAt: 10, rawTransport: '{"id":"event"}' };
        await queue.enqueue("event", payload, { receivedAt: 11, laneKey: "lane" });
        await queue.fail("event", { reason: "transport-unavailable" });
        await channelsDeadLettersResubmitCommand("event", { channel: channelId, json: true });
        const [record] = await queue.listPending();
        expect(record).toMatchObject({ id: "event", laneKey: "lane", attempts: 0 });
        expect(record?.payload).toEqual({ ...payload, receivedAt: record?.receivedAt });
        expect(record?.receivedAt).toBeGreaterThan(11);
        if (source === "installed-setup") {
          expect(resolveDiscoverableScopedChannelPluginIds).toHaveBeenCalledWith(
            expect.objectContaining({ channelIds: [channelId] }),
          );
          expect(loadChannelSetupPluginRegistrySnapshotForChannel).toHaveBeenCalledWith(
            expect.objectContaining({
              channel: channelId,
              pluginId: "external-owner",
              forceSetupOnlyChannelPlugins: true,
            }),
          );
        } else {
          expect(loadChannelSetupPluginRegistrySnapshotForChannel).not.toHaveBeenCalled();
        }
      });
    },
  );

  it.each([{ owners: [] }, { owners: ["first-owner", "second-owner"] }])(
    "keeps opaque payloads unchanged when the selected owner is not unique: %j",
    async ({ owners }) => {
      vi.mocked(resolveDiscoverableScopedChannelPluginIds).mockReturnValue(owners);
      await withFailedEvent({ channelId: "opaque-channel" }, async (queue) => {
        await channelsDeadLettersResubmitCommand("event-1", { channel: "opaque-channel" });
        expect((await queue.listPending())[0]?.payload).toEqual({ text: "recover me" });
        expect(loadChannelSetupPluginRegistrySnapshotForChannel).not.toHaveBeenCalled();
      });
    },
  );

  it.each(
    [
      { channel: "telegram", account: "" },
      { channel: "telegram", account: " \t " },
      { channel: " \t ", account: undefined },
    ].flatMap((selectors) => ["list", "resubmit"].map((command) => ({ selectors, command }))),
  )("rejects blank selectors at the $command boundary", async ({ selectors, command }) => {
    await withOpenClawTestState(stateOptions, async () => {
      const options = { ...selectors, json: true };
      const action =
        command === "list"
          ? channelsDeadLettersListCommand(options)
          : channelsDeadLettersResubmitCommand("event-1", options);
      await expect(action).rejects.toThrow(ExpectedCliError);
      await expect(action).rejects.toThrow(
        selectors.channel?.trim() ? "--account must not be blank" : "--channel is required.",
      );
      expect(runtime.log).not.toHaveBeenCalled();
      expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    });
  });
});
