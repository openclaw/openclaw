import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveCurrentConversationByDelivery } from "../../config/sessions/conversation-registry.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { createRequestGatewayMethodRegistry } from "../../gateway/server-methods.js";
import { sendHandlers } from "../../gateway/server-methods/send.js";
import type { GatewayRequestHandler } from "../../gateway/server-methods/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { createChannelTestPluginBase } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { createMessageTool } from "./message-tool-execution.js";
import {
  messageGatewayContext,
  registerMessageChannel,
  stubMessageSecrets,
} from "./message-tool-execution.test-support.js";

afterEach(() => {
  vi.restoreAllMocks();
  resetPluginRuntimeStateForTest();
});

it.each([
  { owners: 1, sourceOnly: false, visibility: "all", reason: "room_binding_unavailable" },
  { owners: 2, sourceOnly: false, visibility: "all", reason: "room_binding_ambiguous" },
  { owners: 1, sourceOnly: true, visibility: "all", reason: "post_permission_denied" },
  { owners: 1, sourceOnly: false, visibility: "self", reason: "turn_permission_denied" },
] as const)("returns $reason to the calling agent before either effect", async (scenario) => {
  await withOpenClawTestState({ prefix: "room-handoff-" }, async (state) => {
    const channel = "nextcloud-talk";
    const accountId = "default";
    const target = "nextcloud-talk:reviewroom";
    const agentId = "main";
    const shared = scenario.reason === "room_binding_unavailable";
    const sessionKey = shared ? "agent:main:main" : "agent:main:nextcloud-talk:group:origin";
    const storePath = path.join(state.agentDir(), "openclaw-agent.sqlite");
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} }, defaults: { workspace: state.workspaceDir } },
      session: { store: storePath },
      ...(shared
        ? {
            bindings: [
              {
                agentId,
                match: { channel, accountId, peer: { kind: "group" as const, id: "origin" } },
                session: { groupScope: "main" as const },
              },
            ],
          }
        : {}),
      tools: {
        message: { actions: { allow: ["send", "send_and_run"] } },
        sessions: { visibility: scenario.visibility },
      },
      channels: { [channel]: { enabled: true } },
    };
    setRuntimeConfigSnapshot(cfg, cfg);
    stubMessageSecrets();
    const post = vi.fn(async () => ({ channel, messageId: "unexpected-post" }));
    registerMessageChannel({
      ...createChannelTestPluginBase({
        id: channel,
        capabilities: { chatTypes: ["group"] },
      }),
      outbound: { deliveryMode: "direct", sendText: post },
      messaging: {
        verifyRoomHandoffGroup: async () => true,
        normalizeTarget: (s) => (s.startsWith("nextcloud-talk:") ? s : "nextcloud-talk:" + s),
        targetResolver: { looksLikeId: () => true },
      },
    });
    const scope = { agentId, storePath };
    const sessionId = "caller-session";
    const to = "nextcloud-talk:origin";
    await replaceSessionEntry(
      { ...scope, sessionKey },
      {
        sessionId,
        updatedAt: 1,
        chatType: "group",
        delivery: {
          kind: "external",
          route: { channel, accountId, target: { to } },
          context: { channel, accountId, to },
          origin: { provider: channel, accountId, chatType: "group", to },
        },
      },
    );
    for (let index = 0; index < scenario.owners; index++) {
      await replaceSessionEntry(
        {
          ...scope,
          sessionKey:
            index === 0
              ? "agent:main:nextcloud-talk:group:reviewroom"
              : `agent:main:private-binding-${index}`,
        },
        {
          sessionId: `private-incarnation-${index}`,
          updatedAt: index + 1,
          chatType: "group",
          delivery: {
            kind: "external",
            route: { channel, accountId, target: { to: target } },
            context: { channel, accountId, to: target },
            origin: { provider: channel, accountId, chatType: "group", to: target },
          },
        },
      );
    }
    expect(
      await resolveCurrentConversationByDelivery(scope, { channel, accountId, target }),
    ).toMatchObject(
      scenario.owners === 2
        ? { ambiguous: true }
        : {
            conversation: { sessionId: "private-incarnation-0", kind: "group" },
          },
    );

    const admit = vi.fn<GatewayRequestHandler>(({ respond }) => {
      respond(true, { status: "accepted", runId: "unexpected-run" });
    });
    const methods = createRequestGatewayMethodRegistry({ agent: admit, "chat.send": admit });
    const context = messageGatewayContext(() => cfg, sendHandlers["message.action"]!, {
      getGatewayMethodRegistry: () => methods,
      dedupe: new Map(),
    });
    const run = createOperationalRunInstanceRef("room-handoff-test");
    const authority = claimAgentRunDelegatedAuthority(run);
    const source = {
      currentChannelProvider: channel,
      currentChannelId: "origin",
      currentChatType: "group" as const,
    };
    const capability = mintMessageActionTurnCapability({
      agentId,
      sessionKey,
      sessionId,
      runId: run.runId,
      requesterAccountId: accountId,
      toolContext: source,
    });
    try {
      const invoke = () =>
        withGatewayToolCallerIdentity(
          {
            agentId,
            sessionKey,
            operationalRunInstance: run,
            assertToolAllowed: () => {},
            gatewayContextResolver: () => context,
            receiptAuthority: () => {
              if (!validateAgentRunDelegatedAuthority(authority)) {
                throw new Error("caller is no longer active");
              }
            },
          },
          () =>
            createMessageTool({
              ...source,
              config: cfg,
              agentId,
              agentSessionKey: sessionKey,
              sessionId,
              runId: run.runId,
              agentAccountId: accountId,
              sourceReplyOnly: scenario.sourceOnly,
              messageActionTurnCapability: capability,
            }).execute("room-handoff-call", {
              action: "send",
              run: true,
              channel,
              accountId,
              target,
              message: "Review this request.",
            }),
        );
      const result = await invoke();
      const content = result.content.find((part) => part.type === "text");
      expect(content?.type).toBe("text");
      if (content?.type !== "text") {
        throw new Error("missing caller-visible result");
      }
      expect(JSON.parse(content.text)).toMatchObject({
        reason: scenario.reason,
        post: "not_attempted",
        turn: "not_started",
      });
      if (
        scenario.reason === "post_permission_denied" ||
        scenario.reason === "turn_permission_denied"
      ) {
        expect(result.details).toMatchObject({ nextStep: expect.stringContaining("permissions") });
      }
      if (scenario.reason === "room_binding_ambiguous") {
        expect(result.details).toMatchObject({
          nextStep: expect.stringContaining("No request was posted. Ask the operator"),
        });
      }
      expect(JSON.stringify(result)).not.toMatch(/private-(?:binding|incarnation)-/);
    } finally {
      revokeMessageActionTurnCapability(capability);
      releaseAgentRunDelegatedAuthority(authority);
      expect(post).not.toHaveBeenCalled();
      expect(admit).not.toHaveBeenCalled();
    }
  });
});
