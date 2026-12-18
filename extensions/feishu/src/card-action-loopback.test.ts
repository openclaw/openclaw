import path from "node:path";
import { buffer } from "node:stream/consumers";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import {
  createEmptyPluginRegistry,
  createPluginRuntimeMock,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import {
  isControlCommandMessage,
  shouldComputeCommandAuthorized,
} from "openclaw/plugin-sdk/command-detection";
import * as bindingRuntime from "openclaw/plugin-sdk/conversation-binding-runtime";
import { createInteractiveConversationBindingHelpers } from "openclaw/plugin-sdk/plugin-runtime";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker, withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClawdbotConfig } from "../runtime-api.js";
import { createConfiguredFeishuRoute, createFeishuTestConfig } from "./bot.test-support.js";
import { cardActionReplayGuard, resolvedCardActionChatTypes } from "./card-action-state.js";
import { handleFeishuCardAction, type FeishuCardActionEvent } from "./card-action.js";
import { createFeishuCardInteractionEnvelope } from "./card-interaction.js";
import { FEISHU_APPROVAL_REQUEST_ACTION } from "./card-ux-approval.js";
import { feishuDedupeState } from "./dedup-state.js";
import { MESSAGE_PATH, withFeishuTransport } from "./outbound.send-authority.test-fixtures.js";
import { buildFeishuPresentationCard, resolveFeishuRichReply } from "./presentation-card.js";
import { setFeishuRuntime } from "./runtime.js";
import { sendCardFeishu } from "./send.js";
import { createFeishuThreadBindingManager } from "./thread-bindings.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));
beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("feishu-card-loopback-"));
  cardActionReplayGuard.clearMemory();
  resolvedCardActionChatTypes.clear();
  feishuDedupeState.reset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawStateDatabaseAsync();
  resetPluginStateStoreForTests();
  resetPluginRuntimeStateForTest();
  vi.unstubAllEnvs();
});

it.each([false, true])(
  "resolves delivered binding cards over SDK HTTP without an agent turn (notice failure: %s)",
  async (failNotice) => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    await withFeishuTransport(async ({ cfg, requests, respond }) => {
      const runtime = createPluginRuntimeMock({ config: { current: () => cfg } });
      setFeishuRuntime(runtime);
      const manager = createFeishuThreadBindingManager({ cfg, accountId: "default" });
      try {
        const helpers = createInteractiveConversationBindingHelpers({
          registration: { pluginId: "fixture-plugin", pluginRoot: tempDirs.make("feishu-plugin-") },
          senderId: "ou_binding_user",
          conversation: { channel: "feishu", accountId: "default", conversationId: "oc_delivery" },
        });
        const requested = await helpers.requestConversationBinding({ summary: "SDK binding" });
        if (requested.status !== "pending") {
          throw new Error("Expected a pending binding approval");
        }
        const presentation = resolveFeishuRichReply(requested.reply).presentation;
        if (!presentation) {
          throw new Error("Expected an approval presentation");
        }
        await sendCardFeishu({
          cfg,
          to: "chat:oc_delivery",
          card: buildFeishuPresentationCard({ presentation }),
        });
        const messages = () => requests.filter((request) => request.path === MESSAGE_PATH);
        const sent = JSON.parse(messages()[0]!.body);
        expect(sent).toMatchObject({ receive_id: "oc_delivery", msg_type: "interactive" });
        const button = JSON.parse(sent.content).body.elements[0];
        expect(button).toMatchObject({ tag: "button", text: { content: "Allow once" } });
        const event: FeishuCardActionEvent = {
          operator: { open_id: "ou_binding_user" },
          token: "binding-click",
          action: { tag: "button", value: button.behaviors[0].value },
          context: { chat_id: "oc_delivery", open_message_id: "om_accepted" },
        };
        const environment = { ...createRuntimeEnv(), log: vi.fn() };
        const click = () => handleFeishuCardAction({ cfg, event, runtime: environment });
        if (failNotice) {
          respond(async (request, response) => {
            if (request.path !== MESSAGE_PATH) {
              return false;
            }
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ code: 230001, msg: "synthetic notice failure" }));
            return true;
          });
          await expect(click()).rejects.toThrow("synthetic notice failure");
        } else {
          await click();
        }
        const binding = await helpers.getCurrentConversationBinding();
        expect(binding?.pluginId).toBe("fixture-plugin");
        expect(binding?.conversationId).toBe("oc_delivery");
        expect(messages()).toHaveLength(2);
        expect(messages()[1]?.receiveIdType).toBe("chat_id");
        expect(JSON.parse(messages()[1]!.body)).toMatchObject({
          receive_id: "oc_delivery",
          content: expect.stringContaining("Allowed fixture-plugin to bind this conversation once"),
        });
        expect(environment.log.mock.calls.flat().join("\n")).not.toContain(
          "persistent state error",
        );
        await closeOpenClawStateDatabaseAsync();
        cardActionReplayGuard.clearMemory();
        await expect(click()).resolves.toBeUndefined();
        expect(await helpers.getCurrentConversationBinding()).toEqual(binding);
        expect(messages()).toHaveLength(2);
        expect(runtime.channel.inbound.run).not.toHaveBeenCalled();
      } finally {
        manager.stop();
      }
    });
  },
);

it.each(["pairing", "ACP"] as const)(
  "delivers %s notices for DM card actions without using callback IDs as reply targets",
  async (notice) => {
    vi.spyOn(bindingRuntime, "resolveConfiguredBindingRoute").mockReturnValue(
      createConfiguredFeishuRoute(),
    );
    vi.spyOn(bindingRuntime, "ensureConfiguredBindingRouteReady").mockResolvedValue({
      ok: false,
      error: "runtime unavailable",
    });
    await withFeishuTransport(async ({ cfg, requests }) => {
      const sender = "ou_sender_1";
      const pairing = notice === "pairing";
      const config = createFeishuTestConfig({
        ...cfg.channels?.feishu,
        dmPolicy: pairing ? "pairing" : "allowlist",
        allowFrom: pairing ? [] : [sender],
        resolveSenderNames: false,
      });
      setFeishuRuntime(createPluginRuntimeMock({ config: { current: () => config } }));
      const value = createFeishuCardInteractionEnvelope({
        k: "quick",
        a: "feishu.quick_actions.help",
        q: "/help",
        c: { u: sender, t: "p2p" },
      });
      const click = (id: string) =>
        handleFeishuCardAction({
          cfg: config,
          runtime: createRuntimeEnv(),
          event: {
            operator: { open_id: sender },
            token: `click-${notice}-${id}`,
            action: { tag: "button", value },
            context: { open_message_id: id },
          },
        });
      await click("card-action-c-temporary");
      if (!pairing) {
        await click("om_original");
      }
      const sends = requests.filter((request) => request.path.startsWith(MESSAGE_PATH));
      expect(sends.map((request) => request.path)).toEqual(
        pairing ? [MESSAGE_PATH] : [MESSAGE_PATH, `${MESSAGE_PATH}/om_original/reply`],
      );
      expect(sends[0]?.receiveIdType).toBe("open_id");
      expect(JSON.parse(sends[0]!.body)).toMatchObject({
        receive_id: sender,
        content: expect.stringContaining(pairing ? "TESTCODE" : "runtime unavailable"),
      });
    });
  },
);

it.each(["http-error", "nonzero", "missing-data", "missing-type", "visibility-only"])(
  "refuses unknown chat classification over SDK HTTP (%s)",
  async (failure) => {
    const requests: Array<{ path: string; to: unknown; type: string | null; content: unknown }> =
      [];
    let healthy = false;
    await withServer(
      (req, res) => {
        void (async () => {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          const raw = (await buffer(req)).toString();
          const body = raw ? JSON.parse(raw) : {};
          requests.push({
            path: url.pathname,
            to: body.receive_id,
            type: url.searchParams.get("receive_id_type"),
            content: body.content,
          });
          res.setHeader("content-type", "application/json");
          if (url.pathname.includes("tenant_access_token")) {
            expect(body.app_id).toBe("cli_card_selected");
            return res.end(
              JSON.stringify({
                code: 0,
                tenant_access_token: "synthetic-card-token",
                expire: 7200,
              }),
            );
          }
          expect(req.headers.authorization).toBe("Bearer synthetic-card-token");
          if (url.pathname === "/open-apis/im/v1/chats/oc_card_dm") {
            return res.end(JSON.stringify({ code: 0, data: { chat_mode: "p2p" } }));
          }
          if (url.pathname === "/open-apis/im/v1/chats/oc_card_fixture") {
            if (!healthy && failure === "http-error") {
              res.statusCode = 503;
            }
            return res.end(
              JSON.stringify(
                healthy
                  ? { code: 0, data: { chat_mode: "group", name: "Synthetic group" } }
                  : failure === "nonzero" || failure === "http-error"
                    ? { code: 99, msg: "private-provider-detail" }
                    : failure === "missing-data"
                      ? { code: 0 }
                      : {
                          code: 0,
                          data: failure === "visibility-only" ? { chat_type: "private" } : {},
                        },
              ),
            );
          }
          expect(url.pathname).toBe("/open-apis/im/v1/messages");
          return res.end(JSON.stringify({ code: 0, data: { message_id: "om_synthetic_notice" } }));
        })().catch((error: unknown) => {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(error) }));
        });
      },
      async (origin) => {
        const cfg: ClawdbotConfig = {
          session: { store: path.join(process.env.OPENCLAW_STATE_DIR!, "sessions.json") },
          channels: {
            feishu: {
              defaultAccount: "selected",
              dmPolicy: "allowlist",
              allowFrom: ["ou_card_operator"],
              groupPolicy: "allowlist",
              groupAllowFrom: ["oc_card_fixture"],
              requireMention: true,
              resolveSenderNames: false,
              typingIndicator: false,
              accounts: {
                selected: {
                  appId: "cli_card_selected",
                  appSecret: "synthetic-card-secret",
                  domain: origin,
                },
                sibling: {
                  appId: "cli_card_sibling",
                  appSecret: "synthetic-sibling-secret",
                  domain: origin,
                },
              },
            },
          },
        };
        const runtime = createPluginRuntimeMock({ config: { current: () => cfg } });
        vi.mocked(runtime.channel.routing.resolveAgentRoute).mockReturnValue({
          agentId: "main",
          accountId: "selected",
          channel: "feishu",
          sessionKey: "agent:main:feishu:group:oc_card_fixture",
          mainSessionKey: "agent:main:main",
          lastRoutePolicy: "session",
          matchedBy: "binding.account",
        });
        runtime.channel.inbound.buildContext = buildChannelInboundEventContext;
        runtime.channel.commands.shouldComputeCommandAuthorized = shouldComputeCommandAuthorized;
        runtime.channel.commands.isControlCommandMessage = isControlCommandMessage;
        const run = vi
          .spyOn(runtime.channel.inbound, "run")
          .mockResolvedValue({ admission: { kind: "dispatch" }, dispatched: false });
        setFeishuRuntime(runtime);
        const env = { ...createRuntimeEnv(), log: vi.fn(), error: vi.fn() };
        const commandAction = createFeishuCardInteractionEnvelope({
          k: "quick",
          a: "feishu.payload.button",
          q: "/help",
        });
        const event: FeishuCardActionEvent = {
          operator: { open_id: "ou_card_operator" },
          token: "unknown-click",
          context: { chat_id: "oc_card_fixture" },
          action: { tag: "button", value: { ...commandAction, chat_type: "p2p" } },
        };
        const click = () =>
          handleFeishuCardAction({
            cfg,
            event,
            accountId: "selected",
            botOpenId: "ou_card_bot",
            runtime: env,
          });
        await click();
        expect(env.error).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        const notices = () => requests.filter((r) => r.path === "/open-apis/im/v1/messages");
        expect(notices()).toEqual([
          expect.objectContaining({
            to: "oc_card_fixture",
            type: "chat_id",
            content: expect.stringContaining("action was not run"),
          }),
        ]);
        expect(JSON.stringify(notices())).not.toContain("private-provider-detail");
        expect(env.log.mock.calls.flat().join("\n")).not.toContain("private-provider-detail");
        event.token = "unknown-approval";
        event.action.value = createFeishuCardInteractionEnvelope({
          k: "meta",
          a: FEISHU_APPROVAL_REQUEST_ACTION,
          m: { command: "/new" },
          c: { u: "ou_card_operator", h: "oc_card_fixture", e: Date.now() + 60_000 },
        });
        await click();
        expect(notices()).toHaveLength(2);
        expect(notices()[1]?.content).toContain("action was not run");
        expect(run).not.toHaveBeenCalled();
        if (failure !== "nonzero") {
          return;
        }
        healthy = true;
        await click();
        expect(notices()).toHaveLength(2);
        expect(run).not.toHaveBeenCalled();
        event.token = "recovered-click";
        event.action.value = commandAction;
        await click();
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0]?.[0].raw).toMatchObject({
          chatId: "oc_card_fixture",
          chatType: "group",
        });
        expect(notices()).toHaveLength(2);
        expect(env.error).not.toHaveBeenCalled();
        cfg.channels!.feishu!.groupAllowFrom = ["oc_another_group"];
        event.token = "disallowed-group-click";
        await click();
        expect(run).toHaveBeenCalledTimes(1);
        expect(env.log.mock.calls.flat().join("\n")).toContain("not in groupAllowFrom");
        cfg.channels!.feishu!.groupAllowFrom = ["oc_card_fixture"];
        cfg.channels!.feishu!.groupSenderAllowFrom = ["ou_other_operator"];
        event.token = "disallowed-sender-click";
        await click();
        expect(run).toHaveBeenCalledTimes(1);
        expect(env.log.mock.calls.flat().join("\n")).toContain("sender allowlist");
        cfg.channels!.feishu!.groupSenderAllowFrom = [];
        event.token = "unmentioned-click";
        await handleFeishuCardAction({ cfg, event, accountId: "selected", runtime: env });
        expect(run).toHaveBeenCalledTimes(1);
        expect(env.log.mock.calls.flat().join("\n")).toContain("did not mention bot");
        event.context.chat_id = "oc_card_dm";
        event.token = "lookup-dm-click";
        await click();
        expect(run).toHaveBeenCalledTimes(2);
        expect(run.mock.calls[1]?.[0].raw).toMatchObject({ chatId: "oc_card_dm", chatType: "p2p" });
        event.context = {};
        event.token = "no-chat-id-click";
        await click();
        expect(run).toHaveBeenCalledTimes(3);
        event.operator.open_id = "ou_other_operator";
        event.token = "no-chat-id-denied-click";
        await click();
        expect(run).toHaveBeenCalledTimes(3);
        expect(env.log.mock.calls.flat().join("\n")).toContain("blocked unauthorized sender");
        expect(env.error).not.toHaveBeenCalled();
      },
    );
  },
);
