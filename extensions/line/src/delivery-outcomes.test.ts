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

const REPLIES = ["none", "accepted", "unreadable", "incomplete", "refused", "500", "dropped"];
const PUSHES = ["accepted", "unreadable", "incomplete", "bad-request", "refused", "500"];
type Caller = "ordinary reply" | "message tool";
type Row = { reply: string; pushes: string[]; preparation: boolean };
type Attempt = { label: string; outcome: string; texts: string[]; ids: string[] };

const pushScripts = PUSHES.flatMap((first) =>
  ["", ...PUSHES].map((second) => [first, second].filter(Boolean)),
);
const rows: Row[] = REPLIES.flatMap((reply) =>
  (reply === "none" ? pushScripts : [[], ...pushScripts]).flatMap((pushes) =>
    [false, true].map((preparation) => ({ reply, pushes, preparation })),
  ),
);

const reachedChat = ({ outcome }: Attempt) =>
  ["accepted", "unreadable", "incomplete"].includes(outcome);
const provenUnsent = ({ outcome }: Attempt) => outcome === "refused" || outcome === "bad-request";

afterEach(() => vi.restoreAllMocks());

async function play(caller: Caller, { reply, pushes, preparation }: Row) {
  const size = [5, 7, 12][pushes.length] ?? 0;
  const segments = Array.from({ length: size }, (_, index) =>
    index === 5
      ? { type: "flex" as const, message: { type: "flex" as const, altText: "card", contents: {} } }
      : { type: "text" as const, text: `t${index + 1}` },
  );
  const attempts: Attempt[] = [];
  const attempt = async (label: string, outcome: string, messages: readonly object[]) => {
    const texts = messages.map((message) => ("text" in message ? String(message.text) : "card"));
    const all = texts.map((text) => `${label}-${text}`);
    const ids = outcome === "accepted" ? all : outcome === "incomplete" ? all.slice(0, 1) : [];
    attempts.push({ label, outcome, texts, ids });
    if (outcome === "accepted") {
      return lineResult(all[0] ?? "", "u1", all);
    }
    const message = `${label}:${outcome}`;
    if (outcome === "unreadable" || outcome === "incomplete") {
      throw createChannelPartialDeliveryError(new Error(message), {
        messageIds: ids,
        visibleReplySent: true,
      });
    }
    if (outcome === "dropped") {
      throw Object.assign(new Error(message), { code: "ECONNRESET" });
    }
    const status = { refused: 403, "bad-request": 400 }[outcome] ?? 500;
    throw new HTTPFetchError(message, {
      status,
      statusText: outcome,
      headers: new Headers(),
      body: "{}",
    });
  };
  const script = [...pushes];
  createDeps({
    processLineMessage: () => segments as never,
    buildMediaMessage: async () => {
      throw new Error("preparation");
    },
    replyMessageLine: (_token, messages) => attempt("reply", reply, messages),
    pushMessagesLine: (_to, messages) =>
      attempt(`push${attempts.length}`, script.shift() ?? "accepted", messages),
  });
  const payload = { text: "answer", ...(preparation ? { mediaUrl: "https://x.test/a.png" } : {}) };
  const replyToken = reply === "none" ? undefined : "token";
  let result: { error?: unknown; ids?: string[] };
  if (caller === "ordinary reply") {
    result = await deliver(payload, {}, { claimReplyToken: () => replyToken }).then(
      (delivery) => ("error" in delivery ? { error: delivery.error } : {}),
      (error: unknown) => ({ error }),
    );
  } else {
    setLineRuntime({
      channel: { text: { chunkText: (text: string) => [text] } },
    } as unknown as PluginRuntime);
    const event = { accountId: "acc", chatId: "u1", messageId: "m1", replyToken };
    const close = openLineReplyEvent(event);
    const target = { cfg: LINE_TEST_CFG, accountId: "acc", to: "u1" };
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
    status: error === undefined ? "delivered" : partial ? "partial" : "failed",
    reported: error instanceof Error ? error.message.split(" ")[0] : undefined,
    ids: partial ? (partial.receipt?.platformMessageIds ?? partial.messageIds) : result.ids,
    size,
  };
}

it.each<Caller>(["ordinary reply", "message tool"])(
  "reports what reached the chat for every reply and push outcome of an %s",
  async (caller) => {
    const mismatches: unknown[] = [];
    for (const row of rows) {
      const { attempts, size, ...result } = await play(caller, row);
      const visible = attempts.some(reachedChat);
      const failures = attempts.filter(
        ({ label, outcome }) =>
          outcome !== "accepted" && !(label === "reply" && outcome === "refused"),
      );
      const replyFailure = failures.find(({ label }) => label === "reply");
      const failure = replyFailure ?? failures.at(-1);
      const preparation = row.preparation && (visible || caller === "ordinary reply");
      const expected = {
        status: !failure && !row.preparation ? "delivered" : visible ? "partial" : "failed",
        reported: preparation ? "preparation" : failure && `${failure.label}:${failure.outcome}`,
        ids:
          visible && (caller === "message tool" || failure || row.preparation)
            ? attempts.flatMap(({ ids }) => ids)
            : undefined,
      };
      const repeated = attempts.flatMap((sent, index) =>
        provenUnsent(sent)
          ? []
          : attempts
              .slice(index + 1)
              .flatMap(({ texts }) => texts.filter((text) => sent.texts.includes(text))),
      );
      const attempted = new Set(attempts.flatMap(({ texts }) => texts));
      const skipped =
        attempts.at(-1)?.outcome === "accepted"
          ? Array.from({ length: size }, (_, index) => `t${index + 1}`).filter(
              (text) => text !== "t6" && !attempted.has(text),
            )
          : [];
      if (
        !isDeepStrictEqual(
          { ...result, repeated, skipped },
          { ...expected, repeated: [], skipped: [] },
        )
      ) {
        mismatches.push({ row, attempts, result, expected, repeated, skipped });
      }
    }
    expect(mismatches).toEqual([]);
  },
);
