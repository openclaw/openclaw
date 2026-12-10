import path from "node:path";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { resolveCommandAuthorizationAsync } from "openclaw/plugin-sdk/command-auth-native";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it, vi } from "vitest";
import {
  getSock,
  installWebMonitorInboxUnitTestHooks,
  mockLoadConfig,
  startInboxMonitor,
  waitForInboundWorkDrained,
} from "../../monitor-inbox.test-harness.js";
import type { GroupHistoryEntry } from "./inbound-context.js";
import { createWebOnMessageHandler } from "./on-message.js";
import {
  boundarySelf as self,
  boundaryPeer as peer,
  boundaryAccount as accountId,
  createReplyBoundary,
  registerReplyBoundary,
  type ReplyResolver,
} from "./reply-boundary.test-helper.js";

installWebMonitorInboxUnitTestHooks();

const group = "120363000001@g.us";
const other = "+12025550102";
const excluded = "+12025550103";
const crossChannel = "+12025550104";

describe("WhatsApp group-scoped sender inbox to reply boundary", () => {
  it.each(["all", "allowlist", "allowlist_quote"] as const)(
    "preserves %s history and quote semantics for literal and access-group lists",
    async (mode) => {
      await withTempHome(
        async (root) => {
          const boundary = await createReplyBoundary(root, group, {
            kind: "group",
            account: {
              allowFrom: [self],
              groupPolicy: "open",
              contextVisibility: mode,
              groups: { [group]: { allowFrom: [peer, other], requireMention: true } },
            },
          });
          const { cfg, backgroundTasks } = boundary;
          cfg.accessGroups = {
            collaborators: {
              type: "message.senders",
              members: { "*": [peer], whatsapp: [other], telegram: [crossChannel] },
            },
          };
          mockLoadConfig.mockReturnValue(cfg);
          getSock().user.id = `${self.slice(1)}@s.whatsapp.net`;
          const histories = new Map<string, GroupHistoryEntry[]>();
          const replyResolver = vi.fn<ReplyResolver>(async (ctx) => {
            const commandAuth = await resolveCommandAuthorizationAsync({
              cfg,
              ctx,
              commandAuthorized: ctx.CommandAuthorized === true,
            });
            expect(commandAuth.senderIsOwner).toBe(false);
            expect(commandAuth.isAuthorizedSender).toBe(false);
            return { text: "collaborator reply" };
          });
          const handler = createWebOnMessageHandler({
            cfg,
            buildContext: buildChannelInboundEventContext,
            verbose: false,
            connectionId: "scoped-sender-proof",
            maxMediaBytes: 1024,
            groupHistoryLimit: 20,
            groupHistories: histories,
            groupMemberNames: new Map(),
            backgroundTasks,
            replyResolver,
            replyLogger: getChildLogger({ module: "scoped-sender-proof" }),
          });
          const handlerErrors: unknown[] = [];
          const received = vi.fn(async (msg: Parameters<typeof handler>[0]) => {
            try {
              await handler(msg);
            } catch (error) {
              handlerErrors.push(error);
            }
          });
          const { listener, sock } = await startInboxMonitor(received, {
            cfg,
            accountId,
            authDir: path.join(root, "auth"),
            durableInboundQueue: createChannelIngressQueueForTests({
              channelId: "whatsapp",
              accountId,
              stateDir: path.join(root, "ingress"),
            }),
          });
          const registration = registerReplyBoundary(listener);
          let sequence = 0;
          const emit = async (sender: string, body: string, quoteSender?: string) => {
            sequence++;
            sock.ev.emit("messages.upsert", {
              type: "notify",
              messages: [
                {
                  key: {
                    id: `scoped-${mode}-${sequence}`,
                    remoteJid: group,
                    participant: `${sender.slice(1)}@s.whatsapp.net`,
                    fromMe: false,
                  },
                  messageTimestamp: Math.floor(Date.now() / 1000),
                  pushName: sender === excluded ? "Owner" : "Collaborator",
                  message: {
                    extendedTextMessage: {
                      text: body,
                      contextInfo: {
                        ...(body.includes("@bot")
                          ? { mentionedJid: [`${self.slice(1)}@s.whatsapp.net`] }
                          : {}),
                        ...(quoteSender
                          ? {
                              stanzaId: `quote-${sequence}`,
                              participant: `${quoteSender.slice(1)}@s.whatsapp.net`,
                              quotedMessage: { conversation: "quoted context" },
                            }
                          : {}),
                      },
                    },
                  },
                },
              ],
            });
            await waitForInboundWorkDrained();
            await Promise.all(backgroundTasks);
            expect(handlerErrors).toEqual([]);
          };
          try {
            for (const list of [[peer, other], ["accessGroup:collaborators"]]) {
              const scoped = cfg.channels!.whatsapp!.accounts!.work!.groups![group]!;
              scoped.allowFrom = ["*"];
              for (const [sender, body] of [
                [peer, "current member history"],
                [other, "other member history"],
                [excluded, "excluded history"],
                [crossChannel, "cross-channel history"],
              ]) {
                await emit(sender!, body!);
              }
              expect(received).toHaveBeenCalled();
              expect([...histories.keys()]).toEqual([`whatsapp:${accountId}:group:${group}`]);
              const before = replyResolver.mock.calls.length;
              expect(histories.get(`whatsapp:${accountId}:group:${group}`)).toHaveLength(4);
              scoped.allowFrom = list;
              await emit(excluded, "@bot denied sender");
              expect(replyResolver).toHaveBeenCalledTimes(before);
              expect(histories.get(`whatsapp:${accountId}:group:${group}`)).toHaveLength(4);
              await emit(peer, "/activation always");
              expect(replyResolver).toHaveBeenCalledTimes(before);
              await emit(peer, "@bot collaborate", excluded);
              expect(replyResolver).toHaveBeenCalledTimes(before + 1);
              const ctx = replyResolver.mock.calls.at(-1)![0];
              expect(ctx.Body).toContain("current member history");
              expect(ctx.Body).toContain("other member history");
              expect(ctx.Body?.includes("excluded history")).toBe(mode === "all");
              expect(ctx.Body?.includes("cross-channel history")).toBe(mode === "all");
              expect(ctx.Body?.includes("quoted context")).toBe(mode !== "allowlist");
              expect(ctx.Body).not.toContain("denied sender");
              await emit(peer, "@bot quote admitted member", other);
              expect(replyResolver.mock.calls.at(-1)![0].Body).toContain("quoted context");
              expect(sock.sendMessage).toHaveBeenCalled();
              histories.clear();
            }
          } finally {
            await listener.close();
            await Promise.allSettled(backgroundTasks);
            registration.dispose();
          }
        },
        {
          prefix: "whatsapp-scoped-sender-",
          env: { OPENCLAW_CONFIG_PATH: (root) => path.join(root, ".openclaw", "openclaw.json") },
        },
      );
    },
  );
});
