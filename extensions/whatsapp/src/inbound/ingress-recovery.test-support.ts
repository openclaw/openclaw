import fs from "node:fs/promises";
import path from "node:path";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { GetReplyOptions, MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import { expect, vi } from "vitest";
import { createMonitorContext } from "../auto-reply/monitor/monitor.test-support.js";
import { createWebOnMessageHandler } from "../auto-reply/monitor/on-message.js";
import {
  createWhatsAppIngressMonitor,
  createWhatsAppDurableInboundMessageId,
  type WhatsAppDurableInboundQueue,
  type WhatsAppIngressMetadata,
} from "./durable-receive.js";
import { attachWhatsAppIngressLifecycle } from "./ingress-lifecycle.js";
import { createTestWebInboundMessage } from "./test-message.test-helper.js";

function createQueue(stateDir: string) {
  return createChannelIngressQueueForTests<
    Parameters<WhatsAppDurableInboundQueue["enqueue"]>[1],
    WhatsAppIngressMetadata
  >({ channelId: "whatsapp", accountId: "acct", stateDir, now: () => Date.now() });
}

export async function requeueWhatsAppQuestion(
  stateDir: string,
  enqueue: (ctx: MsgContext, opts: GetReplyOptions, restart: boolean) => Promise<void>,
  policy?: {
    initialLimit: number;
    limit: number;
    onlyBob: boolean;
    mapping?: "unchanged" | "removed" | "changed";
  },
  editScenario?: "remapped" | "retry-checkpoint",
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
  const inbound = (id: string, body: string, sender = "111", isEdit = false) =>
    createTestWebInboundMessage({
      event: { id, isEdit },
      payload: { body },
      platform: {
        chatJid: group,
        senderJid: `${sender}@s.whatsapp.net`,
        selfJid: "123@s.whatsapp.net",
      },
      wasMentioned: id === "ask",
      group: { mentions: { jids: id === "ask" ? ["123@s.whatsapp.net"] : [] } },
      admission: {
        conversation: { kind: "group", id: group },
        sender: { id: `+${sender}` },
      },
    });
  for (const restart of [false, true]) {
    if (restart && editScenario === "retry-checkpoint") {
      vi.useFakeTimers();
    }
    if (restart && mappingPath) {
      if (policy?.mapping === "removed") {
        await fs.rm(mappingPath);
      } else if (policy?.mapping === "changed" || remapForEdit) {
        await fs.writeFile(mappingPath, JSON.stringify("+222"));
      }
    }
    const context = createMonitorContext();
    const handler = createWebOnMessageHandler({
      ...context,
      buildContext: buildChannelInboundEventContext,
      cfg: {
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
      dispatchReplyFromConfig: async ({ ctx, replyOptions }) => {
        await enqueue(ctx, replyOptions!, restart);
        replyOptions!.turnAdoptionLifecycle!.onDeferred!();
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      },
    });
    const onError = vi.fn();
    const monitor = createWhatsAppIngressMonitor({
      queue,
      pollIntervalMs: 10,
      onError,
      dispatch: async ({ message: raw }, lifecycle) => {
        await handler(
          attachWhatsAppIngressLifecycle(
            raw.key.id === "edit"
              ? inbound("note", raw.message!.conversation!, "111", true)
              : inbound(raw.key.id!, raw.message!.conversation!, policy?.mapping ? "111" : "222"),
            lifecycle,
          ),
        );
        return { kind: raw.key.id === "edit" ? "completed" : "deferred" };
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
            { id: "gate", body: "omitted-middle" },
            { id: "receipt", body: `${"z".repeat(1_000)} Bring the receipt.` },
          ];
          const folded = inbound("receipt", batchedMessages.map((part) => part.body).join("\n"));
          folded.group = { ...folded.group, batchedMessages };
          await handler(folded);
        }
        await monitor.admit({
          message: {
            key: { remoteJid: group, id: "ask" },
            message: { conversation: "Which day @123?" },
          },
          receivedAt: 1,
        });
      }
      await monitor.waitForIdle();
      expect(onError).not.toHaveBeenCalled();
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
      const text = saved.parts.map((part) => part.body).join("\n");
      expect(text.length).toBeLessThanOrEqual(2_000);
      expect(text).not.toContain("omitted-middle");
      expect(text).not.toContain("omitted-route");
      expect(saved.parts.find((part) => part.id === "manifest")?.body).toContain("…[omitted]…");
      expect(saved.parts.find((part) => part.id === "route")?.body).toBe("");
      if (restart) {
        await handler(inbound("dock", "Dock 7", "111", true));
        await handler(inbound("manifest", "Manifest updated.", "111", true));
        await handler(inbound("gate", "Use gate B.", "111", true));
        if (editScenario === "retry-checkpoint") {
          failCheckpoint = true;
          await monitor.admit({
            message: {
              key: { remoteJid: group, id: "edit" },
              message: { conversation: "The delivery is Friday." },
            },
            receivedAt: Date.now(),
          });
          await monitor.waitForIdle();
          const editId = createWhatsAppDurableInboundMessageId({ remoteJid: group, id: "edit" });
          const [retry] = await queue.listPending();
          expect(retry).toMatchObject({ id: editId, attempts: 1 });
          expect(retry!.lastError).toContain(writeFailure.message);
          const snapshot = async () =>
            Object.values((await queue.listClaims())[0]!.metadata!.groupHistory!)[0]!;
          expect((await snapshot()).entries[0]!.parts[0]!.body).toBe("The delivery is Thursday.");
          await vi.advanceTimersByTimeAsync(1_000);
          await monitor.waitForIdle();
          expect((await snapshot()).entries[0]!.parts[0]!.body).toBe("The delivery is Friday.");
          expect((await queue.enqueue(editId, retry!.payload)).kind).toBe("completed");
        } else {
          await handler(
            inbound("note", "The delivery is Friday.", remapForEdit ? "222" : "111", true),
          );
        }
        await handler(
          inbound("note", "The delivery is Saturday.", remapForEdit ? "111" : "222", true),
        );
      }
    } finally {
      await Promise.allSettled(context.backgroundTasks);
      await monitor.stop();
      vi.useRealTimers();
    }
  }
}
