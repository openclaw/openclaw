import { isDeepStrictEqual } from "node:util";
import { HTTPFetchError } from "@line/bot-sdk";
import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { afterEach, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../api.js";
import { createDeps, LINE_TEST_CFG } from "./auto-reply-delivery.test-helpers.js";
import { lineResult } from "./channel.sendPayload.test-support.js";
import { deliver } from "./delivery.test-support.js";
import { lineOutboundAdapter } from "./outbound.js";
import { openLineReplyEvent } from "./reply-tokens.js";
import { lineMessageActions } from "./rich-messages.js";
import { setLineRuntime } from "./runtime.js";

const PARTIAL = ["unreadable", "incomplete", "cancelled-after-acceptance"];
const PUSHES = ["accepted", ...PARTIAL, "bad-request", "refused", "500", "cancelled"];
const REPLIES = ["none", "accepted", ...PARTIAL, "refused", "500", "dropped", "cancelled"];
type Caller = "ordinary reply" | "message tool";
type Row = { reply: string; pushes: string[]; cardAt: number; preparation: boolean };
type Attempt = { label: string; outcome: string; sent: string[]; ids: string[] };

const pushScripts = PUSHES.flatMap((first) =>
  ["", ...PUSHES].map((second) => [first, second].filter(Boolean)),
);
const rows: Row[] = REPLIES.flatMap((reply) =>
  (reply === "none" ? pushScripts : [[], ...pushScripts]).flatMap((pushes) =>
    [1, 6].flatMap((cardAt) =>
      [false, true].map((preparation) => ({ reply, pushes, cardAt, preparation })),
    ),
  ),
);

function answer({ pushes, cardAt }: Row): string[] {
  const size = [5, 7, 12][pushes.length] ?? 0;
  return Array.from({ length: size }, (_, index) =>
    index + 1 === cardAt ? "card" : `t${index + 1}${index + 1 === size ? "+buttons" : ""}`,
  );
}

function expectedRequests(row: Row): string[] {
  const requests: string[] = [];
  const script = [...row.pushes];
  let pending = answer(row);
  if (row.reply !== "none") {
    requests.push(`reply ${pending.slice(0, 5).join(",")}`);
    if (row.reply.startsWith("cancelled")) {
      return requests;
    }
    pending = row.reply === "refused" ? pending : pending.slice(5);
  }
  while (pending.length > 0) {
    const batch = pending.slice(0, 5);
    const outcome = script.shift() ?? "accepted";
    requests.push(`push ${batch.join(",")}`);
    if (outcome === "bad-request" && batch.includes("card")) {
      pending = pending.filter((message) => message !== "card");
    } else if (["accepted", "unreadable", "incomplete"].includes(outcome)) {
      pending = pending.slice(5);
    } else {
      break;
    }
  }
  return requests;
}

function createSender() {
  let row: Row = { reply: "none", pushes: [], cardAt: 6, preparation: false };
  let script: string[] = [];
  let attempts: Attempt[] = [];
  const attempt = async (label: string, outcome: string, messages: readonly object[]) => {
    const sent = messages.map(
      (message) =>
        ("text" in message ? String(message.text) : "card") +
        ("quickReply" in message && message.quickReply ? "+buttons" : ""),
    );
    const all = sent.map((message) => `${label}${attempts.length}-${message}`);
    const ids = outcome === "accepted" ? all : outcome === "incomplete" ? all.slice(0, 1) : [];
    const message = `${label}${attempts.length}:${outcome}`;
    attempts.push({ label, outcome, sent, ids });
    if (outcome === "accepted") {
      return lineResult(all[0] ?? "", "u1", all);
    }
    const cause = Object.assign(new Error(message), {
      ...(outcome.startsWith("cancelled") ? { name: "AbortError" } : {}),
      ...(outcome === "dropped" ? { code: "ECONNRESET" } : {}),
    });
    if (PARTIAL.includes(outcome)) {
      throw createChannelPartialDeliveryError(cause, { messageIds: ids, visibleReplySent: true });
    }
    const status = { refused: 403, "bad-request": 400, "500": 500 }[outcome];
    throw status
      ? new HTTPFetchError(message, {
          status,
          statusText: outcome,
          headers: new Headers(),
          body: "{}",
        })
      : cause;
  };
  createDeps({
    processLineMessage: () =>
      answer(row).map((message) =>
        message === "card"
          ? { type: "flex", message: { type: "flex", altText: "card", contents: {} } as never }
          : { type: "text", text: message.replace("+buttons", "") },
      ),
    buildMediaMessage: async () => {
      throw new Error("preparation");
    },
    replyMessageLine: (_token, messages) => attempt("reply", row.reply, messages),
    pushMessagesLine: (_to, messages) => attempt("push", script.shift() ?? "accepted", messages),
  });
  setLineRuntime({
    channel: { text: { chunkText: (text: string) => [text] } },
  } as unknown as PluginRuntime);

  return async (caller: Caller, next: Row) => {
    row = next;
    script = [...next.pushes];
    attempts = [];
    const line = { quickReplies: ["Yes"] };
    const payload = {
      text: "answer",
      channelData: { line },
      ...(next.preparation ? { mediaUrl: "https://x.test/a.png" } : {}),
    };
    const replyToken = next.reply === "none" ? undefined : "token";
    let result: { error?: unknown; ids?: string[] };
    if (caller === "ordinary reply") {
      result = await deliver(payload, line, { claimReplyToken: () => replyToken }).then(
        (delivery) => ("error" in delivery ? { error: delivery.error } : {}),
        (error: unknown) => ({ error }),
      );
    } else {
      const target = { cfg: LINE_TEST_CFG, accountId: "acc", to: "u1" };
      const close = openLineReplyEvent({
        accountId: "acc",
        chatId: "u1",
        messageId: "m1",
        replyToken,
      });
      const prepared = await lineMessageActions.prepareSendPayload!({
        ctx: {
          ...target,
          channel: "line",
          action: "send",
          params: {},
          toolContext: { currentMessageId: "m1" },
        },
        to: "u1",
        payload,
      });
      result = await lineOutboundAdapter.sendPayload!({
        ...target,
        text: payload.text,
        payload: prepared!,
      }).then(
        (sent) => ({ ids: sent.receipt?.platformMessageIds }),
        (error: unknown) => ({ error }),
      );
      close();
    }
    const { error } = result;
    const partial = isChannelPartialDeliveryError(error) ? error.deliveryResult : undefined;
    return {
      attempts,
      requests: attempts.map(({ label, sent }) => `${label} ${sent.join(",")}`),
      status: error === undefined ? "delivered" : partial ? "partial" : "failed",
      reported: error instanceof Error ? error.message.split(" ")[0] : undefined,
      ids: partial ? (partial.receipt?.platformMessageIds ?? partial.messageIds) : result.ids,
    };
  };
}

afterEach(() => vi.restoreAllMocks());

const CALLERS: Caller[] = ["ordinary reply", "message tool"];

it.each(CALLERS)("sends and reports every reply and push outcome of an %s", async (caller) => {
  const play = createSender();
  const mismatches: unknown[] = [];
  for (const row of rows) {
    const { attempts, ...result } = await play(caller, row);
    const named = attempts.map((attempt, index) => ({
      ...attempt,
      name: `${attempt.label}${index}:${attempt.outcome}`,
    }));
    const failures = named.filter(
      ({ label, outcome }) =>
        outcome !== "accepted" && !(label === "reply" && outcome === "refused"),
    );
    const failure =
      failures.find(({ label, outcome }) => label === "reply" || PARTIAL.includes(outcome)) ??
      failures.at(-1);
    const visible = attempts.some(({ outcome }) => ["accepted", ...PARTIAL].includes(outcome));
    const delivered = !failure && !row.preparation;
    const expected = {
      requests: expectedRequests(row),
      status: delivered ? "delivered" : visible ? "partial" : "failed",
      reported:
        row.preparation && (visible || caller === "ordinary reply") ? "preparation" : failure?.name,
      ids:
        visible && !(delivered && caller === "ordinary reply")
          ? attempts.flatMap(({ ids }) => ids)
          : undefined,
    };
    if (!isDeepStrictEqual(result, expected)) {
      mismatches.push({ row, result, expected });
    }
  }
  expect(mismatches).toEqual([]);
});

const first = "reply t1,t2,t3,t4,t5";
it.each(
  CALLERS.flatMap((caller) => [
    { caller, reply: "500", pushes: ["accepted"], requests: [first, "push card,t7+buttons"] },
    {
      caller,
      reply: "unreadable",
      pushes: ["accepted"],
      requests: [first, "push card,t7+buttons"],
    },
    {
      caller,
      reply: "500",
      pushes: ["bad-request"],
      requests: [first, "push card,t7+buttons", "push t7+buttons"],
    },
    { caller, reply: "cancelled-after-acceptance", pushes: ["accepted"], requests: [first] },
  ]),
)("$caller sends $requests after reply $reply", async ({ caller, requests, ...row }) => {
  const result = await createSender()(caller, { ...row, cardAt: 6, preparation: false });
  expect(result.requests).toEqual(requests);
});
