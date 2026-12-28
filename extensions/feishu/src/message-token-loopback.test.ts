import { text as readBody } from "node:stream/consumers";
import { inspect } from "node:util";
import { withUserAccessToken } from "@larksuiteoapi/node-sdk";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import type { ClawdbotConfig } from "../runtime-api.js";
import { createFeishuClient } from "./client.js";
import { withFeishuSendContext } from "./send-context.js";
import { sendMessageFeishu } from "./send.js";

type Message = { bearer?: string; body: string; path: string; recipient: string };
type Reply = { code: number | string; status?: number };
async function withMessages(
  respond: (message: Message, count: number) => Reply | Promise<Reply>,
  run: (fixture: {
    messages: Message[];
    exchanges: string[];
    send: (
      recipient?: string,
      accountId?: string,
      replyToMessageId?: string,
    ) => ReturnType<typeof sendMessageFeishu>;
    client: ReturnType<typeof createFeishuClient>;
  }) => Promise<void>,
  onExchange?: (count: number) => string | void | Promise<string> | { status: number },
) {
  const messages: Message[] = [];
  const exchanges: string[] = [];
  await withServer(
    (request, response) => {
      void (async () => {
        const body = await readBody(request);
        const data = JSON.parse(body) as { receive_id?: string; app_secret?: string };
        let status = 200;
        let payload: unknown;
        const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        if (path === "/open-apis/auth/v3/tenant_access_token/internal") {
          const label = data.app_secret === "secondary-fixture" ? "secondary" : "primary";
          exchanges.push(label);
          const token = (await onExchange?.(exchanges.length)) ?? `${label}-${exchanges.length}`;
          if (typeof token === "object") {
            status = token.status;
            payload = { code: 1, msg: "refresh failed" };
          } else {
            payload = { code: 0, tenant_access_token: token, expire: 7200 };
          }
        } else if (
          path === "/open-apis/im/v1/messages" ||
          path === "/open-apis/im/v1/messages/om_parent/reply"
        ) {
          const message = {
            bearer: request.headers.authorization,
            body,
            recipient: data.receive_id ?? "",
            path,
          };
          messages.push(message);
          const reply = await respond(message, messages.length);
          status = reply.status ?? 200;
          payload = {
            code: reply.code,
            msg: reply.code ? "provider refusal" : "ok",
            data: { message_id: "om_accepted" },
          };
        } else {
          status = 404;
          payload = { code: -1 };
        }
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      })().catch(() => {
        response.writeHead(500);
        response.end();
      });
    },
    async (domain) => {
      const account = { appId: "cli_recovery", appSecret: "primary-fixture", domain };
      const cfg = {
        channels: {
          feishu: {
            ...account,
            defaultAccount: "default",
            accounts: {
              default: account,
              secondary: { ...account, appSecret: "secondary-fixture" },
            },
          },
        },
      } as ClawdbotConfig;
      await run({
        messages,
        exchanges,
        client: createFeishuClient(account),
        send: (recipient, accountId, replyToMessageId) =>
          sendMessageFeishu({
            cfg,
            to: `chat:${recipient ?? "oc_recovery"}`,
            text: "fixture",
            accountId,
            replyToMessageId,
            replyInThread: Boolean(replyToMessageId),
          }),
      });
    },
  );
}

it.each([200, 400])(
  "recovers a rejected cached tenant token on public sends (HTTP %i)",
  async (status) => {
    await withMessages(
      (_, count) => (count === 2 ? { code: 99991663, status } : { code: 0 }),
      async ({ send, messages, exchanges }) => {
        await send();
        await expect(send()).resolves.toMatchObject({ messageId: "om_accepted" });
        expect(messages.map(({ bearer }) => bearer)).toEqual([
          "Bearer primary-1",
          "Bearer primary-1",
          "Bearer primary-2",
        ]);
        expect(messages[2]?.body).toBe(messages[1]?.body);
        expect(exchanges).toEqual(["primary", "primary"]);
      },
    );
  },
);

it("retries a threaded reply in place with the original UUID even if the same token is reissued", async () => {
  await withMessages(
    () => ({ code: 99991663, status: 400 }),
    async ({ send, messages, exchanges }) => {
      await expect(send("oc_recovery", "default", "om_parent")).rejects.toThrow("provider refusal");
      expect(exchanges).toHaveLength(2);
      expect(messages.map(({ path }) => path)).toEqual(
        Array(2).fill("/open-apis/im/v1/messages/om_parent/reply"),
      );
      expect(messages[1]).toEqual(messages[0]);
      expect(JSON.parse(messages[0]!.body)).toMatchObject({
        reply_in_thread: true,
        uuid: expect.any(String),
      });
    },
    () => "same-fixture",
  );
});

it("refreshes a rejected grant after concurrent cold lookups returned the same token", async () => {
  const firstSent = createDeferred();
  const secondSent = createDeferred();
  await withMessages(
    async (_, count) => {
      if (count === 1) {
        firstSent.resolve();
        await secondSent.promise;
        return { code: 99991663 };
      }
      secondSent.resolve();
      return { code: 0 };
    },
    async ({ send, messages, exchanges }) => {
      await Promise.all([send("oc_one"), send("oc_two")]);
      expect(messages.map(({ bearer }) => bearer)).toEqual([
        "Bearer cold",
        "Bearer cold",
        "Bearer renewed",
      ]);
      expect(messages[2]?.body).toBe(messages[0]?.body);
      expect(exchanges).toHaveLength(3);
    },
    async (count) => {
      if (count === 2) {
        await firstSent.promise;
      }
      return count <= 2 ? "cold" : "renewed";
    },
  );
});

it("coalesces concurrent rejections, ignores late stale replies, and isolates accounts with the same app ID", async () => {
  const held = createDeferred();
  const late = createDeferred();
  const overlap = createDeferred();
  let overlapping = 0;
  await withMessages(
    async ({ bearer, recipient }) => {
      if (bearer === "Bearer primary-1" && recipient !== "oc_warm") {
        if (recipient === "oc_late") {
          held.resolve();
          await late.promise;
        } else {
          if (++overlapping === 2) {
            overlap.resolve();
          }
          await overlap.promise;
        }
        return { code: 99991663 };
      }
      return { code: 0 };
    },
    async ({ send, exchanges, messages }) => {
      await send("oc_warm");
      await send("oc_secondary", "secondary");
      const delayed = send("oc_late");
      try {
        await held.promise;
        await Promise.all([send("oc_one"), send("oc_two")]);
      } finally {
        late.resolve();
        overlap.resolve();
        await delayed;
      }
      await send("oc_secondary", "secondary");
      expect(exchanges).toEqual(["primary", "secondary", "primary"]);
      for (const who of ["oc_late", "oc_one", "oc_two"]) {
        expect(
          messages.filter(({ recipient }) => recipient === who).map(({ bearer }) => bearer),
        ).toEqual(["Bearer primary-1", "Bearer primary-3"]);
      }
      expect(
        messages
          .filter(({ recipient }) => recipient === "oc_secondary")
          .map(({ bearer }) => bearer),
      ).toEqual(["Bearer secondary-2", "Bearer secondary-2"]);
    },
  );
});

it.each([
  { code: 99991663, exchanges: 2, attempts: 2 },
  { code: 99991664, exchanges: 1, attempts: 1 },
  { code: "99991663", exchanges: 1, attempts: 1 },
])("bounds persistent refusal and does not coerce provider code $code", async (scenario) => {
  await withMessages(
    () => ({ code: scenario.code, status: 400 }),
    async ({ send, messages, exchanges }) => {
      await expect(send()).rejects.toThrow("provider refusal");
      expect(messages).toHaveLength(scenario.attempts);
      expect(exchanges).toHaveLength(scenario.exchanges);
    },
  );
});

it("does not replace a caller-supplied credential even when identical to the cached tenant token", async () => {
  await withMessages(
    (_, count) => ({ code: count === 2 ? 99991663 : 0 }),
    async ({ client, send, messages, exchanges }) => {
      await send();
      const result = await client.im.message.create(
        {
          params: { receive_id_type: "chat_id" },
          data: { msg_type: "text", content: "{}", receive_id: "oc_caller" },
        },
        withUserAccessToken("primary-1"),
      );
      expect(result.code).toBe(99991663);
      await send();
      expect(exchanges).toEqual(["primary"]);
      expect(messages.map(({ bearer }) => bearer)).toEqual(Array(3).fill("Bearer primary-1"));
    },
  );
});

it("keeps request data out of SDK logs when the refresh endpoint fails", async () => {
  const logged = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await withMessages(
      () => ({ code: 99991663 }),
      async ({ send, messages, exchanges }) => {
        await expect(send()).rejects.toThrow(/400/);
        expect(exchanges).toHaveLength(2);
        expect(messages).toHaveLength(1);
        expect(
          logged.mock.calls.some((args) => inspect(args, { depth: 8 }).includes("primary-fixture")),
        ).toBe(false);
      },
      (count) => (count === 2 ? { status: 400 } : undefined),
    );
  } finally {
    logged.mockRestore();
  }
});

it("does not dispatch the replay after cancellation during tenant refresh", async () => {
  const controller = new AbortController();
  await withMessages(
    (_, count) => ({ code: count === 2 ? 99991663 : 0 }),
    async ({ send, messages, exchanges }) => {
      await send();
      await expect(
        withFeishuSendContext({ signal: controller.signal }, () => send()),
      ).rejects.toThrow(/retired/);
      expect(exchanges).toHaveLength(2);
      expect(messages).toHaveLength(2);
    },
    (count) => {
      if (count === 2) {
        controller.abort();
      }
    },
  );
});
