import fs from "node:fs/promises";
import path from "node:path";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { GetReplyOptions, MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import { expect, vi } from "vitest";
import { createMonitorContext } from "../auto-reply/monitor/monitor.test-support.js";
import { createWebOnMessageHandler } from "../auto-reply/monitor/on-message.js";
import { serializeWhatsAppDurableInboundMessage } from "./durable-payload.js";
import {
  createWhatsAppIngressMonitor,
  createWhatsAppDurableInboundMessageId,
  type WhatsAppDurableInboundQueue,
  type WhatsAppIngressMetadata,
} from "./durable-receive.js";
import { attachWhatsAppIngressLifecycle } from "./ingress-lifecycle.js";
import { createWhatsAppInboundMessageDebouncer } from "./message-debounce.js";
import { createTestWebInboundMessage } from "./test-message.test-helper.js";

function createQueue(stateDir: string) {
  return createChannelIngressQueueForTests<
    Parameters<WhatsAppDurableInboundQueue["enqueue"]>[1],
    WhatsAppIngressMetadata
  >({ channelId: "whatsapp", accountId: "acct", stateDir, now: () => Date.now() });
}

export async function requeueWhatsAppQuestion(
  stateDir: string,
  enqueue: (
    ctx: MsgContext,
    opts: GetReplyOptions,
    restart: boolean,
    cfg: Parameters<typeof createWebOnMessageHandler>[0]["cfg"],
  ) => Promise<void | Awaited<
    ReturnType<
      NonNullable<Parameters<typeof createWebOnMessageHandler>[0]["dispatchReplyFromConfig"]>
    >
  >>,
  policy?: {
    initialLimit: number;
    limit: number;
    onlyBob: boolean;
    blockRecovered?: "live" | "queued" | "broadcast";
    mapping?: "unchanged" | "removed" | "changed";
  },
  editScenario?: "remapped" | "retry-checkpoint",
  checkpoint?: {
    batched: boolean;
    failed: Promise<void>;
    stopQueued: () => Promise<void>;
    waitRecovered: () => Promise<void>;
  },
) {
  const remapForEdit = editScenario === "remapped";
  const queue = createQueue(stateDir);
  let failCheckpoint = false;
  const writeFailure = new Error("edit checkpoint write failed");
  if (editScenario === "retry-checkpoint") {
    const refresh = queue.refreshClaim!.bind(queue);
    vi.spyOn(queue, "refreshClaim").mockImplementation(async (claim, options) => {
      if (failCheckpoint && options?.metadata) {
        failCheckpoint = false;
        throw writeFailure;
      }
      return refresh(claim, options);
    });
  }
  const group = "123@g.us";
  const authDir = policy?.mapping || remapForEdit ? path.join(stateDir, "auth") : undefined;
  const mappingPath = authDir && path.join(authDir, "lid-mapping-999_reverse.json");
  if (mappingPath) {
    await fs.mkdir(authDir!, { recursive: true });
    await fs.writeFile(mappingPath, JSON.stringify("+111"));
  }
  const inbound = (id: string, body: string, sender = "111", revision?: "edit" | "revoke") =>
    createTestWebInboundMessage({
      event: { id, revision, isEdit: revision === "edit" },
      payload: { body },
      platform: {
        chatJid: group,
        senderJid: `${sender}@s.whatsapp.net`,
        selfJid: "123@s.whatsapp.net",
      },
      wasMentioned: id.startsWith("ask"),
      group: { mentions: { jids: id.startsWith("ask") ? ["123@s.whatsapp.net"] : [] } },
      admission: {
        conversation: { kind: "group", id: group },
        sender: { id: `+${sender}` },
      },
    });
  let afterWithdrawal: MsgContext | undefined;
  for (const round of editScenario === "retry-checkpoint" ? [0, 1, 2] : [0, 1]) {
    const restart = round > 0;
    if (checkpoint || (restart && editScenario === "retry-checkpoint")) {
      vi.useFakeTimers();
    }
    if (restart && mappingPath) {
      if (policy?.mapping === "removed") {
        await fs.rm(mappingPath);
      } else if (policy?.mapping === "changed" || remapForEdit) {
        await fs.writeFile(mappingPath, JSON.stringify("+222"));
      }
    }
    if ((checkpoint && restart) || round === 2) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const context = createMonitorContext();
    const handler = createWebOnMessageHandler({
      ...context,
      buildContext: buildChannelInboundEventContext,
      cfg: {
        broadcast:
          restart && policy?.blockRecovered === "broadcast" ? { [group]: ["main"] } : undefined,
        channels: {
          whatsapp: {
            accounts: authDir ? { default: { authDir } } : undefined,
            ...(restart && (policy?.onlyBob || policy?.mapping || remapForEdit)
              ? {
                  groupPolicy: "allowlist",
                  groupAllowFrom: remapForEdit
                    ? ["+111", "+222"]
                    : [policy?.mapping ? "+111" : "+222"],
                  contextVisibility: "allowlist",
                }
              : { groupPolicy: "open" }),
          },
        },
      },
      groupHistoryLimit: policy ? (restart ? policy.limit : policy.initialLimit) : 20,
      dispatchReplyFromConfig: async ({ ctx, replyOptions, cfg }) => {
        if (round === 2) {
          afterWithdrawal = ctx;
          return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
        }
        const result = await enqueue(ctx, replyOptions!, restart, cfg);
        if (result) {
          return result;
        }
        replyOptions!.turnAdoptionLifecycle!.onDeferred!();
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      },
    });
    const onError = vi.fn();
    const debouncer = checkpoint
      ? createWhatsAppInboundMessageDebouncer({
          resolveDebounceMs: () => (restart ? 0 : 60_000),
          onMessage: async (message) => {
            await handler(message);
          },
          onError,
          markRead: async () => {},
          onPendingWorkChanged: () => {},
        })
      : undefined;
    const monitor = createWhatsAppIngressMonitor({
      queue,
      pollIntervalMs: 10,
      onError,
      dispatch: async ({ message: raw, receiveOrder }, lifecycle) => {
        const body = raw.message!.conversation!;
        const msg =
          raw.key.id === "edit"
            ? inbound("note", body, "111", "edit")
            : raw.key.id === "withdraw"
              ? inbound("receipt", body, "111", "revoke")
              : inbound(raw.key.id!, body, policy?.mapping ? "111" : "222");
        if (debouncer) {
          await debouncer.enqueue({ ...msg, receiveOrder, turnAdoptionLifecycle: lifecycle });
        } else {
          await handler(attachWhatsAppIngressLifecycle(msg, lifecycle));
        }
        return {
          kind:
            msg.event.revision || round === 2 || (restart && policy?.blockRecovered)
              ? "completed"
              : "deferred",
        };
      },
    });
    try {
      monitor.start();
      if (!restart) {
        const note = inbound("note", "The delivery is Thursday.");
        if (mappingPath) {
          note.platform.senderJid = "999@lid";
          note.platform.senderE164 = "+111";
        }
        await handler(note);
        if (policy) {
          await handler(inbound("receipt", "Bring the receipt.", "222"));
        } else {
          const batchedMessages = [
            { id: "dock", body: `Dock 6 ${"d".repeat(500)}` },
            { id: "manifest", body: "a".repeat(1_000) },
            { id: "route", body: "omitted-route" },
            { id: "gate", timestamp: 1_700_000_000_000, body: "omitted-middle" },
            { id: "receipt", body: `${"z".repeat(1_000)} Bring the receipt.` },
          ];
          const folded = inbound("receipt", batchedMessages.map((part) => part.body).join("\n"));
          folded.group = { ...folded.group, batchedMessages };
          await handler(folded);
          const temperatures = [
            { id: "forecast", body: "a".repeat(1_300) },
            { id: "low", body: `-5°C${"x".repeat(792)}` },
          ];
          const forecast = inbound("low", temperatures.map((part) => part.body).join("\n"));
          forecast.group = { ...forecast.group, batchedMessages: temperatures };
          await handler(forecast);
        }
        if (checkpoint?.batched) {
          await monitor.admit({
            message: {
              key: { remoteJid: group, id: "part" },
              message: { conversation: "Which day" },
            },
            receivedAt: 1,
            receiveOrder: 1,
          });
        }
        await monitor.admit({
          message: {
            key: { remoteJid: group, id: "ask" },
            message: { conversation: checkpoint?.batched ? "@123?" : "Which day @123?" },
          },
          receivedAt: checkpoint?.batched ? 2 : 1,
          receiveOrder: 2,
        });
      }
      await monitor.waitForIdle();
      if (round === 2) {
        expect(afterWithdrawal?.InboundHistory?.[1]).toMatchObject({
          messageId: "gate",
          timestamp: 1_700_000_000_000,
        });
        expect(afterWithdrawal?.InboundHistory?.[1]?.body).not.toContain("Bring the receipt.");
        continue;
      }
      if (checkpoint && debouncer) {
        if (!restart) {
          const flushed = debouncer.drain();
          await Promise.race([
            checkpoint.failed,
            flushed.then(() => {
              throw onError.mock.calls[0]?.[0] ?? new Error("checkpoint write was not reached");
            }),
          ]);
          await monitor.pause();
          const stopping = checkpoint.stopQueued();
          await vi.advanceTimersByTimeAsync(0);
          const held = await queue.listClaims();
          await vi.advanceTimersByTimeAsync(1_000);
          await Promise.all([flushed, stopping]);
          expect(held).toHaveLength(checkpoint.batched ? 2 : 1);
        } else {
          await debouncer.drain();
          await checkpoint.waitRecovered();
          expect(await queue.listClaims()).toEqual([]);
          expect(await queue.listPending()).toEqual([]);
          for (const id of checkpoint.batched ? ["part", "ask"] : ["ask"]) {
            expect(
              (
                await queue.enqueue(
                  createWhatsAppDurableInboundMessageId({ remoteJid: group, id }),
                  {
                    message: serializeWhatsAppDurableInboundMessage({
                      key: { remoteJid: group, id },
                      message: { conversation: "duplicate" },
                    }),
                    receivedAt: 1,
                  },
                )
              ).kind,
            ).toBe("completed");
          }
        }
        continue;
      }
      expect(onError).not.toHaveBeenCalled();
      if (restart && policy?.blockRecovered) {
        expect(await queue.listClaims()).toEqual([]);
        if (policy.blockRecovered !== "queued") {
          await handler(inbound("ask-next", "Remind me @123?", "222"));
        }
        await handler(inbound("ask-again", "Anything else @123?", "222"));
        continue;
      }
      if (!restart && policy?.blockRecovered === "queued") {
        await monitor.admit({
          message: {
            key: { remoteJid: group, id: "ask-next" },
            message: { conversation: "Remind me @123?" },
          },
          receivedAt: 2,
          receiveOrder: 3,
        });
        await monitor.waitForIdle();
        expect(await queue.listClaims()).toHaveLength(2);
        continue;
      }
      const claims = await queue.listClaims();
      expect(claims).toHaveLength(1);
      if (policy) {
        if (!restart && mappingPath) {
          expect(
            Object.values(claims[0]!.metadata!.groupHistory!)[0]!.entries[0]!.senderIds,
          ).toEqual(expect.arrayContaining(["+111", "999@lid"]));
        }
        continue;
      }
      const saved = Object.values(claims[0]!.metadata!.groupHistory!)[0]!.entries[1]!;
      const text = saved.parts.map((part) => part.body).join("");
      expect(text.length).toBeLessThanOrEqual(2_000);
      expect(text).not.toContain("omitted-middle");
      expect(text).not.toContain("omitted-route");
      expect(saved.parts.find((part) => part.id === "manifest")?.body).toContain("…[omitted]…");
      expect(saved.parts.find((part) => part.id === "route")?.body).toBe("");
      if (restart) {
        await handler(inbound("dock", "Dock 7", "111", "edit"));
        await handler(inbound("manifest", "Manifest updated.", "111", "edit"));
        await handler(inbound("gate", "Use gate B.", "111", "edit"));
        if (editScenario === "retry-checkpoint") {
          const snapshot = async () =>
            Object.values((await queue.listClaims())[0]!.metadata!.groupHistory!)[0]!;
          for (const id of ["edit", "withdraw"]) {
            failCheckpoint = true;
            const before = await snapshot();
            await monitor.admit({
              message: {
                key: { remoteJid: group, id },
                message: { conversation: id === "edit" ? "The delivery is Friday." : "" },
              },
              receivedAt: Date.now(),
            });
            await monitor.waitForIdle();
            const eventId = createWhatsAppDurableInboundMessageId({ remoteJid: group, id });
            const [retry] = await queue.listPending();
            expect(retry).toMatchObject({ id: eventId, attempts: 1 });
            expect(retry!.lastError).toContain(writeFailure.message);
            expect(await snapshot()).toEqual(before);
            await vi.advanceTimersByTimeAsync(1_000);
            await monitor.waitForIdle();
            expect((await snapshot()).entries[0]!.parts[0]!.body).toBe("The delivery is Friday.");
            expect((await queue.enqueue(eventId, retry!.payload)).kind).toBe("completed");
          }
        } else {
          await handler(
            inbound("note", "The delivery is Friday.", remapForEdit ? "222" : "111", "edit"),
          );
        }
        await handler(
          inbound("note", "The delivery is Saturday.", remapForEdit ? "111" : "222", "edit"),
        );
      }
    } finally {
      await Promise.allSettled(context.backgroundTasks);
      await monitor.stop();
      if (!checkpoint || restart) {
        vi.useRealTimers();
      }
    }
  }
}
