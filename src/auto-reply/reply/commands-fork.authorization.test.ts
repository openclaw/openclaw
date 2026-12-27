import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withTestChannelRegistry } from "../../channels/message-access/host-ingress.test-support.js";
import { createAdminIngressFixture } from "../../channels/message-access/operator-authority.test-support.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  listSessionEntriesCore,
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { addSessionMember } from "../../config/sessions/session-sharing-store.native.js";
import { createGatewaySession } from "../../gateway/session-create-service.js";
import {
  getSessionBindingService,
  registerSessionBindingAdapterV2,
  testing,
  type SessionBindingRecord,
} from "../../infra/outbound/session-binding-service.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { resolveCommandAuthorizationAsync } from "../command-auth.js";
import { withReplyDispatcher } from "../dispatch-dispatcher.js";
import { dispatchInboundMessage } from "../dispatch.js";
import type { ReplyPayload } from "../types.js";
import { buildCommandContext } from "./commands-context.js";
import { handleForkCommand } from "./commands-fork.js";
import { buildCommandTestParams } from "./commands.test-harness.js";
import { createReplyAgentDefaults } from "./get-reply-config.test-support.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";

let previousRegistry: ReturnType<typeof captureActivePluginRegistrySnapshot>;
beforeEach(() => {
  previousRegistry = captureActivePluginRegistrySnapshot();
});
afterEach(() => {
  testing.resetSessionBindingAdaptersForTests();
  rollbackStagedPluginRegistry(previousRegistry);
});

it.each(["unchanged", "admission", "native", "binding", "recap"] as const)(
  "rechecks real nonowner command admission before %s fork effects",
  async (stage) => {
    await withOpenClawTestState({ label: "fork-command-authority" }, async (state) => {
      const key = "agent:main:telegram:group:-100123:topic:7";
      const cfg = {
        agents: { defaults: { workspace: state.workspaceDir } },
        commands: { allowFrom: { telegram: ["42"] } },
        messages: { groupChat: { visibleReplies: "automatic" as const } },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const revoke = () =>
        setRuntimeConfigSnapshot({
          ...cfg,
          commands: { allowFrom: { telegram: ["99"] } },
        });
      const effects: string[] = [];
      const records: SessionBindingRecord[] = [];
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: "telegram",
          capabilities: { chatTypes: ["group"], threads: true },
        }),
        conversationBindings: {
          prepareFork: async (input) => ({
            ok: true,
            assertCurrent: input.assertCurrent,
            formatRecap: (text) => {
              if (stage === "recap") {
                revoke();
              }
              return { text };
            },
            create: async (targetSessionKey) => {
              await Promise.resolve();
              if (stage === "native") {
                revoke();
              }
              input.assertCurrent();
              effects.push("native");
              const binding = await getSessionBindingService().bind({
                targetSessionKey,
                targetKind: "session",
                placement: "current",
                conversation: {
                  channel: "telegram",
                  accountId: "default",
                  conversationId: "-100123:topic:89",
                  parentConversationId: "-100123",
                },
                assertCurrent: input.assertCurrent,
              });
              return { binding };
            },
          }),
        },
        messaging: { resolveDeliveryTarget: () => ({ to: "-100123", threadId: "89" }) },
        outbound: {
          deliveryMode: "direct",
          sendText: async () => {
            effects.push("recap");
            return { channel: "telegram", messageId: "recap" };
          },
        },
      };
      stageActivePluginRegistry(
        createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]),
        null,
        "default",
      );
      registerSessionBindingAdapterV2({
        version: 2,
        channel: "telegram",
        accountId: "default",
        capabilities: { placements: ["current"] },
        assertCurrent() {},
        listBySession: () => records,
        listBySessionAsync: async () => records,
        resolveByConversation: () => null,
        resolveByConversationAsync: async () => null,
        inspectByConversationAsync: async () => null,
        inspectByConversationsAsync: async (refs) => ({
          bindings: refs.map(() => null),
          assertCurrent() {},
        }),
        touchAsync: async () => {},
        bind: async (input) => {
          await Promise.resolve();
          if (stage === "binding") {
            revoke();
          }
          input.assertCurrent?.();
          effects.push("binding");
          const record: SessionBindingRecord = {
            bindingId: "fork:89",
            targetSessionKey: input.targetSessionKey,
            targetKind: "session",
            conversation: input.conversation,
            status: "active",
            boundAt: 1,
          };
          records.push(record);
          return record;
        },
      });
      const source = await createGatewaySession({
        cfg,
        key,
        commandSource: "test",
        creation: { via: "channel" },
      });
      if (!source.ok) {
        throw new Error(source.error.message);
      }
      await appendTranscriptMessage(
        { sessionKey: key, sessionId: source.entry.sessionId },
        { message: { role: "user", content: "Preserved fork source" } },
      );
      const params = buildCommandTestParams("/fork", cfg, {
        Provider: "telegram",
        Surface: "telegram",
        ChatType: "group",
        SenderId: "42",
        From: "telegram:group:-100123",
        To: "-100123",
        OriginatingTo: "-100123",
        MessageThreadId: "7",
        SessionKey: key,
        MessageSid: "fork-authority",
        CommandSource: "native",
      });
      params.isGroup = true;
      params.sessionKey = key;
      params.workspaceDir = state.workspaceDir;
      const auth = await resolveCommandAuthorizationAsync({
        cfg,
        ctx: params.ctx,
        commandAuthorized: true,
      });
      expect(auth).toMatchObject({ isAuthorizedSender: true, senderIsOwner: false });
      params.command = buildCommandContext(
        { cfg, ctx: params.ctx, isGroup: true, triggerBodyNormalized: "/fork" },
        auth,
      );
      if (stage === "admission") {
        revoke();
      }
      const result = await handleForkCommand(params, true);
      expect(effects).toEqual(
        stage === "unchanged"
          ? ["native", "binding", "recap"]
          : stage === "recap"
            ? ["native", "binding"]
            : stage === "binding"
              ? ["native"]
              : [],
      );
      if (stage === "unchanged") {
        expect(
          loadSessionEntry({ sessionKey: records[0]?.targetSessionKey ?? "" })?.createdActor,
        ).toEqual({ type: "human", source: "channel", id: "42" });
      }
      expect(result?.reply?.text).toMatch(
        stage === "unchanged"
          ? /Fork created/
          : stage === "recap"
            ? /recap was not delivered/
            : /authoriz/i,
      );
    });
  },
);

function createDiscordForkPlugin(): ChannelPlugin {
  return {
    ...createChannelTestPluginBase({
      id: "discord",
      capabilities: { chatTypes: ["direct", "group", "channel"], threads: true },
    }),
    conversationBindings: {
      prepareFork: async (input) => ({
        ok: true,
        assertCurrent: input.assertCurrent,
        create: async (targetSessionKey) => {
          input.assertCurrent();
          const binding = await getSessionBindingService().bind({
            targetSessionKey,
            targetKind: "session",
            placement: "current",
            conversation: {
              channel: "discord",
              accountId: input.accountId,
              conversationId: "fork-thread",
              parentConversationId: input.source.conversationId,
            },
            assertCurrent: input.assertCurrent,
          });
          return { binding };
        },
      }),
    },
    messaging: { resolveDeliveryTarget: () => ({ to: "channel:fork-thread" }) },
    outbound: {
      deliveryMode: "direct",
      sendText: async () => ({ channel: "discord", messageId: "recap" }),
    },
  };
}

it.each([
  ["forks for a sandboxed writer", ["operator.write"], "write", "other", "required"],
  ["refuses a read-only role", ["operator.read"], "write", "other", undefined],
  ["refuses a writer who can only view this chat", ["operator.write"], "view", "other", undefined],
  [
    "refuses a session-only writer on someone else's chat",
    ["operator.sessions.write"],
    "write",
    "other",
    undefined,
  ],
  ["forks for the chat's owner", ["operator.sessions.write"], "none", "self", undefined],
  ["refuses the owner's Draft chat", ["operator.sessions.write"], "none", "self", undefined],
  ["refuses an invited collaborator", ["operator.write"], "invited", "other", undefined],
] as const)("linked Discord operator /fork %s", async (label, scopes, others, creator, sandbox) => {
  const records: SessionBindingRecord[] = [];
  await withTestChannelRegistry(createDiscordForkPlugin(), () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const fixture = await createAdminIngressFixture(state, "role", "discord");
      using _ = new DisposableStack();
      _.defer(() => fixture.unregister());
      const catalog = await prepareUserProfileCatalog();
      _.defer(() => catalog.release());
      registerSessionBindingAdapterV2({
        version: 2,
        channel: "discord",
        accountId: "team",
        capabilities: { placements: ["current"] },
        assertCurrent() {},
        listBySession: () => records,
        listBySessionAsync: async () => records,
        resolveByConversation: () => null,
        resolveByConversationAsync: async () => null,
        inspectByConversationAsync: async () => null,
        inspectByConversationsAsync: async (refs) => ({
          bindings: refs.map(() => null),
          assertCurrent() {},
        }),
        touchAsync: async () => {},
        bind: async (input) => {
          const record: SessionBindingRecord = {
            bindingId: "fork-thread",
            targetSessionKey: input.targetSessionKey,
            targetKind: "session",
            conversation: input.conversation,
            status: "active",
            boundAt: 1,
          };
          records.push(record);
          return record;
        },
      });
      const { cfg, admins } = fixture;
      const storePath = path.join(state.sessionsDir("main"), "sessions.json");
      const sessionKey = "agent:main:discord:channel:maintainers";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, storePath },
        {
          sessionId: "discord-parent",
          updatedAt: 1,
          createdActor: {
            type: "human",
            source: "profile",
            id: fixture.admins[creator === "self" ? 0 : 1]!.profile.id,
          },
          ...(sandbox ? { sandbox } : {}),
          ...(label.includes("Draft") ? { visibility: "draft" as const } : {}),
        },
      );
      if (others === "invited") {
        addSessionMember(
          { agentId: "main", sessionKey, storePath },
          { identityId: admins[0]!.profile.id, addedBy: admins[1]!.profile.id, access: "send" },
        );
      }
      await appendTranscriptMessage(
        { sessionKey, sessionId: "discord-parent" },
        { message: { role: "user", content: "Preserved fork source" } },
      );
      await fixture.activatePolicy({
        roles: {
          default: "unassigned",
          definitions: {
            unassigned: {
              scopes: ["operator.read"],
              agents: [],
              sessions: { others: "view" },
              sandbox: "required",
            },
            admin: {
              scopes: [...scopes],
              agents: ["main"],
              sessions: { others, ...(others === "invited" ? { maxInvitedAccess: "send" } : {}) },
              ...(sandbox ? { sandbox } : {}),
            },
          },
        },
      });
      Object.assign(cfg, {
        agents: { defaults: createReplyAgentDefaults(state.workspaceDir) },
        commands: { ...cfg.commands, text: true },
        session: { ...cfg.session, store: storePath },
      });
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const admin = admins[0]!;
      const ctx = await fixture.context(admin.identity.senderId, true, "team", {
        messageId: randomUUID(),
        message: { rawBody: "/fork" },
        access: { commands: { authorized: true } },
      });
      const replies: ReplyPayload[] = [];
      const dispatcher = createReplyDispatcher({
        deliver: async (payload) => {
          replies.push(payload);
        },
      });
      await withPluginRuntimeGatewayContextResolver(
        fixture.resolveGatewayContext,
        () =>
          withReplyDispatcher({
            dispatcher,
            run: () => dispatchInboundMessage({ ctx, cfg, dispatcher }),
          }),
        { inheritRequestScope: false },
      );
      const text = replies.map((reply) => reply.text).join("\n");
      if (label.startsWith("refuses")) {
        expect(text).toMatch(
          label.includes("Draft")
            ? /^Drafts can't be forked from a channel\. Use Fork conversation in the OpenClaw app\.$/
            : others === "invited"
              ? /^OpenClaw did not fork this conversation\. Only the session creator or an admin/
              : /^OpenClaw did not fork this conversation\. Your role/,
        );
        expect(records).toEqual([]);
        expect(
          listSessionEntriesCore({ agentId: "main", storePath }).map((row) => row.sessionKey),
        ).toEqual([sessionKey]);
        return;
      }
      expect(text).toMatch(/^Fork created: fork-thread\./);
      const childKey = records[0]?.targetSessionKey ?? "";
      expect(loadSessionEntry({ agentId: "main", sessionKey: childKey, storePath })?.sandbox).toBe(
        sandbox,
      );
    }),
  );
});
