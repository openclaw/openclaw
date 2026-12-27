import { expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { resolveInboundConversationToolPolicy } from "./reply-tool-authority-inbound.js";
import { prepareSessionEventContext } from "./session-event-context.js";

const read = vi.hoisted(() => vi.fn());
vi.mock("../../config/sessions/conversation-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/conversation-registry.js")>()),
  resolveCurrentSessionPrimaryConversation: read,
}));
it("uses only the current primary room for an event, never the thread title or a rotated route", async ({
  onTestFinished,
}) => {
  const sessionKey = "agent:main:discord:channel:thread-1";
  const target = {
    sessionId: "current",
    generation: "one",
    groupChannel: "#ops",
    storePath: "store",
  };
  const route = { channel: "discord", to: "channel:thread-1", threadId: "child" };
  const prepare = (
    deliveryContext: typeof route & { accountId?: string } = route,
    sessionId = "current",
    groupParentId?: string,
  ) =>
    prepareSessionEventContext({
      cfg: {},
      agentId: "main",
      sessionKey,
      text: "done",
      occurrenceId: "event",
      target: { ...target, sessionId },
      deliveryContext,
      options: { source: "exec", groupParentId },
      assertCurrent() {},
    });
  const plugin: ChannelPlugin = createChannelTestPluginBase({ id: "discord" });
  plugin.groups = {
    resolveToolPolicy: (group) =>
      group.groupSpace === "server" && "groupParentId" in group && group.groupParentId === "parent"
        ? { deny: ["exec"] }
        : undefined,
  };
  setActivePluginRegistry(createTestRegistry([{ pluginId: "discord", source: "test", plugin }]));
  onTestFinished(resetPluginRuntimeStateForTest);
  const stored = {
    channel: "discord",
    target: "thread-1",
    accountId: "default",
    routeContext: { guildId: "server", parentPeerId: "parent" },
  };
  read.mockResolvedValue(stored);
  expect((await prepare(route, "")).GroupSpace).toBeUndefined();
  expect((await prepare(route, "current", "producer")).ThreadParentId).toBe("producer");
  expect(read).not.toHaveBeenCalled();
  const ctx = await prepare();
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({
      agentId: "main",
      sessionKey,
      sessionId: "current",
      storePath: "store",
    }),
  );
  expect(ctx.GroupChannel).toBeUndefined();
  expect(ctx.MessageThreadId).toBe("child");
  expect(resolveInboundConversationToolPolicy({ ctx, config: {} })).toEqual({ deny: ["exec"] });
  for (const change of [
    { channel: "slack" },
    { to: "channel:elsewhere" },
    { accountId: "other" },
  ]) {
    expect((await prepare({ ...route, ...change })).GroupSpace).toBeUndefined();
  }
  read.mockResolvedValue({ ...stored, routeContext: { teamId: "team" } });
  expect(await prepare()).toMatchObject({ GroupSpace: "team", GroupChannel: "#ops" });
  read.mockResolvedValue(undefined);
  expect((await prepare()).GroupSpace).toBeUndefined();
});
