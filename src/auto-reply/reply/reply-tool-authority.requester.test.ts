import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveConversationCapabilityProfile } from "../../agents/conversation-capability-profile.js";
import { isConversationToolAllowed } from "../../agents/conversation-tool-policy-pipeline.js";
import { buildEmbeddedAttemptToolRunContext } from "../../agents/embedded-agent-runner/run/attempt-tool-run-context.js";
import { decodeRequesterOrigin } from "../../agents/requester-origin.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { testing } from "../../sessions/session-controller.test-support.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { buildReplyRunStateParams } from "./agent-runner-run-params.js";
import {
  createTestReplyOperation,
  queueCurrentReplyRunMessage,
} from "./reply-run-registry.test-helpers.js";
import {
  captureInboundRequesterOrigin,
  inboundRequesterRestrictsTools,
  resolveInboundConversationToolPolicy,
} from "./reply-tool-authority-inbound.js";
import { prepareReplyToolAuthority } from "./reply-tool-authority.js";
import { createQueueTestRun, toolAuthorityOverlay } from "./reply-tool-authority.test-support.js";

describe("reply requester authority", () => {
  afterEach(() => {
    testing.resetSessionControllerForTest();
  });

  it.each<{
    name: string;
    senderId: string | undefined;
    accountId?: string;
    senderName?: string;
    unknownOwner?: boolean;
    ownerRestricted?: boolean;
    collaborative?: true;
    conversationId?: string | null;
    threadId?: string;
    accepted: boolean;
  }>([
    { name: "same channel requester", senderId: "alice", accepted: true },
    {
      name: "same requester with changed permissions while collaboration is enabled",
      senderId: "alice",
      collaborative: true,
      accepted: false,
    },
    { name: "another channel requester with equal permissions", senderId: "bob", accepted: false },
    {
      name: "collaborator with fewer permissions",
      senderId: "bob",
      collaborative: true,
      accepted: true,
    },
    {
      name: "collaborator with more permissions",
      senderId: "bob",
      collaborative: true,
      ownerRestricted: true,
      accepted: true,
    },
    {
      name: "collaborator in another conversation",
      senderId: "bob",
      collaborative: true,
      conversationId: "other-room",
      accepted: false,
    },
    {
      name: "collaborator without conversation facts",
      senderId: "bob",
      collaborative: true,
      conversationId: null,
      accepted: false,
    },
    {
      name: "collaborator in another thread",
      senderId: "bob",
      collaborative: true,
      threadId: "other-thread",
      accepted: false,
    },
    {
      name: "collaborator on another account",
      senderId: "bob",
      collaborative: true,
      accountId: "other",
      accepted: false,
    },
    {
      name: "unidentified collaborator",
      senderId: undefined,
      collaborative: true,
      accepted: false,
    },
    {
      name: "same sender on another account",
      senderId: "alice",
      accountId: "other",
      accepted: false,
    },
    { name: "display-name drift", senderId: "alice", senderName: "Alice renamed", accepted: true },
    { name: "unidentified input", senderId: undefined, accepted: false },
    {
      name: "unidentified owner and input",
      senderId: undefined,
      unknownOwner: true,
      accepted: false,
    },
  ])(
    "preserves requester identity for $name",
    async ({
      senderId,
      accountId,
      senderName,
      unknownOwner,
      ownerRestricted,
      collaborative,
      conversationId,
      threadId,
      accepted,
    }) => {
      const run = createQueueTestRun({ prompt: "Alice's work" });
      run.run.conversationId = "shared-room";
      if (ownerRestricted) {
        run.toolsAllow = ["read"];
      }
      if (unknownOwner) {
        delete run.run.senderId;
      }
      const operation = createTestReplyOperation({ sessionId: "requester-identity" });
      const snapshot = prepareReplyToolAuthority(run);
      await operation.bindToolAuthoritySnapshotAsync(snapshot);
      await operation.bindToolAuthorityRouteAsync(run.run);
      const queueMessage = vi.fn(async () => {});
      const cancel = vi.fn();
      operation.attachBackend({ kind: "embedded", cancel, queueMessage });
      operation.setPhase("running");
      const incoming = {
        ...run,
        ...(collaborative ? { toolsAllow: ownerRestricted ? undefined : ["read"] } : {}),
        run: {
          ...run.run,
          senderId,
          senderName,
          agentAccountId: accountId,
          conversationId: conversationId === null ? undefined : (conversationId ?? "shared-room"),
          messageThreadId: threadId,
        },
      };
      const outcome = await queueCurrentReplyRunMessage("requester-identity", "change the work", {
        isInboundUserMessage: true,
        toolAuthorityOverlay: toolAuthorityOverlay(incoming),
        allowCollaborativeSteering: collaborative,
      });
      expect(outcome).toMatchObject(
        accepted
          ? { status: "accepted" }
          : { status: "rejected", reason: "tool_authority_mismatch" },
      );
      expect(queueMessage).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(cancel).not.toHaveBeenCalled();
      expect(snapshot.fingerprint()).toBe(operation.toolAuthorityFingerprint);
    },
  );

  it.each(["scheduled", "legacy-conversation"] as const)(
    "evaluates a fresh request without the incumbent's %s shortcut",
    async (shortcut) => {
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({ id: "telegram" }),
        groups: {
          resolveToolPolicy: ({ cfg, groupId }) =>
            groupId ? cfg.channels?.telegram?.groups?.[groupId]?.tools : undefined,
        },
      };
      await withPluginRuntimeRegistryScope(
        createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]),
        async () => {
          const run = createQueueTestRun({ prompt: "admitted work" });
          if (shortcut === "scheduled") {
            run.run.scheduledToolPolicy = { version: 1, mode: "trusted" };
          } else {
            run.run.conversationToolPolicy = { deny: ["write"] };
          }
          const requesterOrigin = {
            sessionKey: "agent:agent:telegram:group:requester-group",
            messageProvider: "telegram",
            groupId: "requester-group",
            senderId: "alice",
          };
          const deniedConfig: OpenClawConfig =
            shortcut === "scheduled"
              ? { tools: { toolsBySender: { "id:alice": { deny: ["exec"] } } } }
              : {
                  channels: {
                    telegram: { groups: { "requester-group": { tools: { deny: ["exec"] } } } },
                  },
                };
          const snapshot = prepareReplyToolAuthority(run);
          try {
            const original = await snapshot.fingerprintAsync(run.run);
            const allowed = await snapshot.projectRequesterAsync(
              { requesterOrigin, config: {} },
              run.run,
            );
            const denied = await snapshot.projectRequesterAsync(
              { requesterOrigin, config: deniedConfig },
              run.run,
            );
            expect(denied).not.toBe(allowed);
            expect(snapshot.fingerprint(run.run)).toBe(original);
          } finally {
            snapshot.close();
          }
        },
      );
    },
  );

  it("uses the new human requester when steering an origin-bearing continuation", async () => {
    const run = createQueueTestRun({ prompt: "accepted continuation" });
    run.run.sessionKey = "agent:agent:main";
    run.run.config = {
      tools: {
        toolsBySender: {
          "id:permitted": { allow: ["read", "message"] },
          "*": { allow: ["read"] },
        },
      },
    };
    const continuation = {
      ...run,
      run: {
        ...run.run,
        requesterOrigin: {
          sessionKey: "agent:agent:telegram:direct:requester",
          messageProvider: "telegram",
          senderId: "permitted",
        },
      },
    };
    const operation = createTestReplyOperation({ sessionId: "continuation-human-steering" });
    await operation.bindToolAuthoritySnapshotAsync(prepareReplyToolAuthority(continuation));
    await operation.bindToolAuthorityRouteAsync(run.run);
    const queueMessage = vi.fn(async () => {});
    operation.attachBackend({ kind: "embedded", cancel: vi.fn(), queueMessage });
    operation.setPhase("running");
    const inject = (senderId: string) =>
      queueCurrentReplyRunMessage("continuation-human-steering", "new human instruction", {
        isInboundUserMessage: true,
        toolAuthorityOverlay: {
          ...toolAuthorityOverlay(run),
          messageProvider: "telegram",
          senderId,
        },
      });
    await expect(inject("permitted")).resolves.toEqual({ status: "accepted" });
    await expect(inject("guest")).resolves.toMatchObject({
      status: "rejected",
      reason: "tool_authority_mismatch",
    });
    expect(queueMessage).toHaveBeenCalledOnce();
  });

  it("keeps steering in a restricted room of a forked session under that room's policy", async () => {
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({ id: "telegram" }),
      groups: {
        resolveToolPolicy: ({ cfg, groupId }) =>
          groupId ? cfg.channels?.telegram?.groups?.[groupId]?.tools : undefined,
      },
    };
    await withPluginRuntimeRegistryScope(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]),
      async () => {
        const run = createQueueTestRun({ prompt: "room a work" });
        run.run.sessionKey = "agent:agent:fork:7a0f6c7e";
        run.run.chatType = "group";
        run.run.groupId = "room-a";
        run.run.config = {
          channels: { telegram: { groups: { "room-a": { tools: { deny: ["exec"] } } } } },
        };
        run.run.requesterOrigin = {
          sessionKey: run.run.sessionKey,
          messageProvider: "telegram",
          chatType: "group",
          groupId: "room-a",
          senderId: "alice",
        };
        const operation = createTestReplyOperation({ sessionId: "fork-room-steering" });
        await operation.bindToolAuthoritySnapshotAsync(prepareReplyToolAuthority(run));
        await operation.bindToolAuthorityRouteAsync(run.run);
        const queueMessage = vi.fn(async () => {});
        operation.attachBackend({ kind: "embedded", cancel: vi.fn(), queueMessage });
        operation.setPhase("running");
        const inject = (groupId: string) =>
          queueCurrentReplyRunMessage("fork-room-steering", "next instruction", {
            isInboundUserMessage: true,
            toolAuthorityOverlay: { ...toolAuthorityOverlay(run), groupId },
          });
        await expect(inject("room-a")).resolves.toEqual({ status: "accepted" });
        await expect(inject("room-b")).resolves.toMatchObject({
          status: "rejected",
          reason: "tool_authority_mismatch",
        });
        expect(queueMessage).toHaveBeenCalledOnce();
      },
    );
  });

  it.each([
    { policyChannel: undefined, groupChannel: "#ops", expected: { deny: ["exec"] } },
    { policyChannel: undefined, groupChannel: undefined, expected: { deny: ["exec"] } },
    { policyChannel: "", groupChannel: "#ops", expected: undefined },
    { policyChannel: "#ops", groupChannel: "#other", expected: { deny: ["exec"] } },
  ])(
    "looks up tool rules by policy channel $policyChannel and channel $groupChannel",
    ({ policyChannel, groupChannel, expected }) => {
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({ id: "discord" }),
        groups: {
          resolveToolPolicy: (room) =>
            room.groupChannel === "#ops" ? { deny: ["exec"] } : undefined,
        },
      };
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "discord", source: "test", plugin }]),
      );
      onTestFinished(resetPluginRuntimeStateForTest);
      const ctx = {
        Provider: "discord",
        Surface: "discord",
        ChatType: "channel",
        From: "discord:channel:777",
        SessionKey: "agent:main:discord:channel:777",
        GroupSubject: "#ops",
        GroupChannel: groupChannel,
        GroupPolicyChannel: policyChannel,
        SenderId: "222",
      };
      expect(resolveInboundConversationToolPolicy({ ctx, config: {} })).toEqual(expected);
    },
  );

  it.each([
    { who: "the owner", scopes: ["operator.admin"], restricted: false },
    { who: "another person", scopes: ["operator.write"], restricted: true },
  ])("limits web chat in a group by its tool rules for $who", ({ scopes, restricted }) => {
    const ctx = {
      Provider: "webchat",
      Surface: "webchat",
      ChatType: "direct",
      SessionKey: "agent:main:telegram:group:-100123",
      GatewayClientScopes: scopes,
    };
    const config = {
      channels: { telegram: { groups: { "-100123": { tools: { deny: ["exec"] } } } } },
    };
    expect(inboundRequesterRestrictsTools({ ctx, config })).toBe(restricted);

    const { run } = createQueueTestRun({ prompt: "hello" });
    const state = buildReplyRunStateParams({
      ...run,
      senderIsOwner: !restricted,
      requesterOrigin: captureInboundRequesterOrigin(ctx),
    });
    const profile = resolveConversationCapabilityProfile({
      ...buildEmbeddedAttemptToolRunContext(state),
      config,
      sessionKey: ctx.SessionKey,
      messageProvider: "webchat",
      chatType: "direct",
      preparedSessionCapabilityStore: { [ctx.SessionKey]: {} },
    });
    expect(isConversationToolAllowed(profile, "exec")).toBe(!restricted);
  });

  it.each([
    { senderId: "bob", sessionKey: undefined, restricted: false },
    { senderId: "carol", sessionKey: undefined, restricted: true },
    { senderId: "bob", sessionKey: "agent:main:acp:bound", restricted: false },
    { senderId: "carol", sessionKey: "agent:main:acp:bound", restricted: true },
  ])("follows the group's rule for $senderId in $sessionKey", (row) => {
    const { senderId, sessionKey, restricted } = row;
    const ctx = {
      Provider: "webchat",
      Surface: "webchat",
      ChatType: "direct",
      SessionKey: "agent:main:telegram:group:-100123",
    };
    const group = { tools: { deny: ["exec"] }, toolsBySender: { "id:bob": {} } };
    const userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
      input: {
        text: "hello",
        requesterOrigin: {
          sessionKey: ctx.SessionKey,
          messageProvider: "webchat",
          chatType: "direct",
          senderId,
        },
      },
      target: async () => undefined,
    });
    expect(
      inboundRequesterRestrictsTools({
        ctx,
        config: { channels: { telegram: { groups: { "-100123": group } } } },
        sessionKey,
        userTurnTranscriptRecorder,
      }),
    ).toBe(restricted);
  });

  it.each([
    { agent: "codex", group: "none", restricted: true },
    { agent: "main", group: "none", restricted: false },
    { agent: "main", group: "deny", restricted: true },
    { agent: "main", group: "exception", restricted: false },
    { agent: "codex", group: "exception", restricted: true },
  ])("checks the bound ACP agent's rule ($agent) and the group's ($group)", (row) => {
    const ctx = {
      Provider: "webchat",
      Surface: "webchat",
      ChatType: "direct",
      SessionKey: "agent:main:telegram:group:-100123",
      SenderId: "carol",
    };
    const userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
      input: {
        text: "hello",
        requesterOrigin: {
          sessionKey: ctx.SessionKey,
          messageProvider: "webchat",
          chatType: "direct",
          senderId: "carol",
        },
      },
      target: async () => undefined,
    });
    const tools = { toolsBySender: { "id:carol": { deny: ["exec"] } } };
    const group = {
      ...(row.group === "none" ? {} : { tools: { deny: ["exec"] } }),
      ...(row.group === "exception" ? { toolsBySender: { "id:carol": {} } } : {}),
    };
    expect(
      inboundRequesterRestrictsTools({
        ctx,
        config: {
          agents: {
            entries: { main: {}, codex: {}, [row.agent]: { tools } },
          },
          channels: { telegram: { groups: { "-100123": group } } },
        },
        sessionKey: "agent:codex:acp:bound",
        userTurnTranscriptRecorder,
      }),
    ).toBe(row.restricted);
  });

  it("passes the thread's parent conversation to the channel group policy", () => {
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({ id: "discord" }),
      groups: {
        resolveToolPolicy: ({ groupId, groupParentId }) =>
          groupId === "777" && groupParentId === "246" ? { deny: ["exec"] } : undefined,
      },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "discord", source: "test", plugin }]));
    onTestFinished(resetPluginRuntimeStateForTest);
    const ctx = {
      Provider: "discord",
      Surface: "discord",
      ChatType: "channel",
      From: "discord:channel:777",
      SessionKey: "agent:main:discord:channel:777",
      ThreadParentId: "246",
      SenderId: "222",
    };
    expect(resolveInboundConversationToolPolicy({ ctx, config: {} })).toEqual({ deny: ["exec"] });
    const stored = structuredClone(captureInboundRequesterOrigin(ctx));
    expect(decodeRequesterOrigin(stored)?.groupParentId).toBe("246");
  });
});
