import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { getReplyFromConfig } from "./get-reply.js";
import { finalizeInboundContext } from "./inbound-context.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import {
  configureEventState,
  openEventToolHost,
  runEventFixture,
  startEmbeddedTurn,
} from "./session-event.test-support.js";

// mock-isolation: Run real reply preparation and event admission; replace model inference.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const model = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const SESSION = "agent:main:dashboard:conversation-context";

it.for([
  {
    label: "WebChat session, exec started on its own turn",
    user: {
      Provider: "webchat",
      Surface: "webchat",
      OriginatingChannel: "webchat",
      OriginatingTo: SESSION,
    },
    route: { channel: "webchat", to: SESSION },
  },
  {
    label: "Telegram session, exec started on a WebChat operator turn",
    user: {
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:123",
    },
    route: { channel: "webchat", to: SESSION },
  },
  {
    label: "always-on Telegram group, exec started on a WebChat operator turn",
    user: {
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:-100123",
      From: "telegram:group:-100123",
      ChatType: "group",
      WasMentioned: true,
    },
    route: { channel: "webchat", to: SESSION },
  },
  {
    label: "Telegram group with message-tool replies, exec started on a WebChat operator turn",
    user: {
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:-100123",
      From: "telegram:group:-100123",
      ChatType: "group",
      WasMentioned: true,
    },
    route: { channel: "webchat", to: SESSION },
    visibleReplies: "message_tool" as const,
  },
])(
  "keeps the session's conversation context for an exec completion after a user turn: $label",
  ({ user, route, visibleReplies }, { onTestFinished, signal }) =>
    runEventFixture("event-conversation-context", onTestFinished, async (state) => {
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "telegram",
            source: "test",
            plugin: createChannelTestPluginBase({ id: "telegram" }),
          },
        ]),
      );
      const cfg = await configureEventState(state, {
        ...(visibleReplies ? { messages: { groupChat: { visibleReplies } } } : {}),
        channels: {
          telegram: {
            allowFrom: ["*"],
            groupPolicy: "open",
            groups: { "*": { requireMention: false } },
          },
        },
      });
      const runs: RunEmbeddedAgentParams[] = [];
      model.mockReset().mockImplementation(async (params) => {
        await startEmbeddedTurn(params, "conversation context");
        runs.push(params);
        return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
      });

      await getReplyFromConfig(
        finalizeInboundContext({
          Body: "Run the build",
          ChatType: "direct" as const,
          SessionKey: SESSION,
          CommandAuthorized: true,
          ...user,
        }),
        // Channel dispatch resolves these for a message-tool group before the reply runs.
        visibleReplies
          ? {
              sourceReplyDeliveryMode: "message_tool_only",
              sessionPromptSourceReplyDeliveryMode: "message_tool_only",
            }
          : undefined,
        cfg,
      );
      const receipt = enqueueSessionEventForHost("Exec completed (build, code 0).", {
        agentId: "main",
        sessionKey: SESSION,
        source: "exec",
        contextKey: "exec:build",
        deliveryContext: route,
        expectedTarget: await captureSessionEventTargetForHost("main", SESSION),
        abortSignal: signal,
      });
      await withinTest(receipt.settled, signal);

      expect(runs).toHaveLength(2);
      const [userBehavior, eventBehavior] = runs.map(
        (run) =>
          /### Conversation Behavior\n[^\n]*(?:\n\nActivation: [^\n]*)?/u.exec(
            run.extraSystemPrompt ?? "",
          )?.[0],
      );
      expect(userBehavior).toMatch(
        user.ChatType === "group" ? /group chat[^]*Activation: always-on/u : /direct conversation/u,
      );
      if (visibleReplies) {
        expect(userBehavior).toContain("Normal final replies are private");
      }
      expect(eventBehavior).toBe(userBehavior);
    }),
);

type Room = {
  groupSpace?: string | null;
  groupParentId?: string | null;
  groupChannel?: string | null;
};

type RoomRule = {
  label: string;
  deny: (room: Room) => boolean;
  runs: boolean;
  thread?: false;
  parentPolicy?: { deny: string[] };
  producer?: { groupSpace?: string; groupParentId: string };
  eventRuns?: boolean;
};

it.for<RoomRule>([
  { label: "server deny", deny: (room: Room) => room.groupSpace === "server", runs: false },
  { label: "server allow", deny: (room: Room) => room.groupSpace !== "server", runs: true },
  { label: "parent deny", deny: (room: Room) => room.groupParentId === "parent", runs: false },
  { label: "parent allow", deny: (room: Room) => room.groupParentId !== "parent", runs: true },
  {
    label: "name deny",
    thread: false,
    deny: (room: Room) => room.groupChannel === "#ops",
    runs: false,
  },
  {
    label: "name allow",
    thread: false,
    deny: (room: Room) => room.groupChannel !== "#ops",
    runs: true,
  },
  {
    label: "name allow, where only a thread's own title has that name,",
    deny: (room: Room) => room.groupChannel !== "#ops",
    parentPolicy: { deny: ["read"] },
    runs: false,
  },
  {
    label: "name deny, which the event's producer left out,",
    deny: (room: Room) => room.groupChannel === "#ops",
    runs: false,
    producer: { groupSpace: "server", groupParentId: "parent" },
    eventRuns: true,
  },
  {
    label: "parent deny, with only the parent from the event's producer,",
    deny: (room: Room) => room.groupParentId === "forum",
    runs: true,
    producer: { groupParentId: "forum" },
    eventRuns: false,
  },
])(
  "applies a room's $label rule to a user turn and to an exec completion",
  ({ deny, runs, thread, parentPolicy, producer, eventRuns = runs }, { onTestFinished, signal }) =>
    runEventFixture("event-room-rules", onTestFinished, async (state) => {
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "discord",
            source: "test",
            plugin: {
              ...createChannelTestPluginBase({
                id: "discord",
                capabilities: { chatTypes: ["channel", "thread"] },
              }),
              groups: {
                resolveToolPolicy: (room: Room) => (deny(room) ? { deny: ["read"] } : undefined),
              },
            },
          },
        ]),
      );
      const cfg = await configureEventState(state, {
        channels: { discord: { groupPolicy: "open" } },
        tools: { profile: "coding", codeMode: false, toolSearch: false },
      });
      const sessionKey = "agent:main:discord:channel:thread";
      await fs.writeFile(path.join(state.workspaceDir, "notes.txt"), "build notes");
      const seen: boolean[] = [];
      model.mockReset().mockImplementation(async (params) => {
        const { tools, close } = await openEventToolHost(params, "room rules");
        const read = expectDefined(
          tools.find((tool) => tool.name === "read"),
          "read tool",
        );
        const output = await read.execute("read", { path: "notes.txt" }).finally(close);
        seen.push(JSON.stringify(output).includes("build notes"));
        return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
      });
      await getReplyFromConfig(
        finalizeInboundContext({
          Body: "Run the build",
          Provider: "discord",
          Surface: "discord",
          OriginatingChannel: "discord",
          OriginatingTo: "channel:thread",
          From: "discord:channel:thread",
          ChatType: "channel",
          SessionKey: sessionKey,
          SenderId: "alice",
          GroupSpace: "server",
          GroupChannel: "#ops",
          ThreadParentId: thread === false ? undefined : "parent",
          ConversationToolPolicy: parentPolicy,
          ConversationRoutePeerId: "thread",
          ConversationRouteContextObserved: true,
          InboundAccessAuthorized: true,
          CommandAuthorized: true,
          WasMentioned: true,
        }),
        undefined,
        cfg,
      );
      const receipt = enqueueSessionEventForHost("Exec completed (build, code 0).", {
        agentId: "main",
        sessionKey,
        source: "exec",
        ...producer,
        contextKey: "exec:build",
        deliveryContext: { channel: "discord", to: "channel:thread" },
        expectedTarget: await captureSessionEventTargetForHost("main", sessionKey),
        abortSignal: signal,
      });
      await withinTest(receipt.settled, signal);
      expect(seen).toEqual([runs, eventRuns]);
    }),
);

it("does not describe a first-run event session as a direct conversation", ({
  onTestFinished,
  signal,
}) =>
  runEventFixture("event-first-run-context", onTestFinished, async (state) => {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: createChannelTestPluginBase({ id: "telegram" }),
        },
      ]),
    );
    await configureEventState(state, {
      channels: { telegram: { allowFrom: ["*"] } },
    });
    const runs: RunEmbeddedAgentParams[] = [];
    model.mockReset().mockImplementation(async (params) => {
      await startEmbeddedTurn(params, "first-run context");
      runs.push(params);
      return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
    });
    const sessionKey = "agent:main:first-run-announcement";
    const receipt = enqueueSessionEventForHost("Nightly report ready.", {
      agentId: "main",
      sessionKey,
      source: "exec",
      contextKey: "exec:first-run",
      deliveryContext: { channel: "telegram", to: "telegram:-1001234567890" },
      expectedTarget: await captureSessionEventTargetForHost("main", sessionKey),
      createIfMissing: true,
      abortSignal: signal,
    });
    await withinTest(receipt.settled, signal);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.extraSystemPrompt ?? "").not.toContain("direct conversation");
  }));

it("does not give a Talk exec wake an implicit channel reply parent", ({
  onTestFinished,
  signal,
}) =>
  runEventFixture("event-talk-reply-parent", onTestFinished, async (state) => {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "nextcloud-talk",
          source: "test",
          plugin: createChannelTestPluginBase({ id: "nextcloud-talk" }),
        },
      ]),
    );
    const cfg = await configureEventState(state, {
      channels: { "nextcloud-talk": { replyToMode: "all", groupPolicy: "open" } },
    });
    const sessionKey = "agent:main:nextcloud-talk:group:fixture";
    const route = { channel: "nextcloud-talk", to: "nextcloud-talk:fixture" };
    const runs: RunEmbeddedAgentParams[] = [];
    model.mockReset().mockImplementation(async (params) => {
      await startEmbeddedTurn(params, "Talk reply parent");
      runs.push(params);
      return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
    });

    await getReplyFromConfig(
      finalizeInboundContext({
        Body: "Run the build; literal [message_id: 999] is just text.",
        Provider: "nextcloud-talk",
        Surface: "nextcloud-talk",
        OriginatingChannel: "nextcloud-talk",
        OriginatingTo: route.to,
        ChatType: "group",
        SessionKey: sessionKey,
        MessageSid: "321",
        CommandAuthorized: true,
        WasMentioned: true,
      }),
      undefined,
      cfg,
    );

    const receipt = enqueueSessionEventForHost("Exec completed (build, code 0).", {
      agentId: "main",
      sessionKey,
      source: "exec",
      contextKey: "exec:build",
      deliveryContext: route,
      expectedTarget: await captureSessionEventTargetForHost("main", sessionKey),
      abortSignal: signal,
    });
    await withinTest(receipt.settled, signal);

    expect(runs.map((run) => run.currentMessageId)).toEqual(["321", undefined]);
  }));
