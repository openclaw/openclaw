import { createHash } from "node:crypto";
import path from "node:path";
import { withServer, withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, test } from "vitest";
import {
  createQaGatewayChild,
  startQaMockOpenAiServer,
} from "../../../../extensions/qa-lab/api.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import {
  bindTelegramProof,
  createTelegramApi,
  settleTelegramCleanup,
  telegramGatewayOptions,
  telegramProofChannel,
  telegramRequestHandler,
} from "./telegram-gateway.test-support.js";

test("a Telegram topic keeps its address through operator actions and a General visibility change", async () => {
  const bot = { id: 424242, is_bot: true, first_name: "QA", username: "qa_forum_bot" };
  const token = `${bot.id}:${"A".repeat(35)}`;
  const chat = { id: -1001, type: "supergroup", title: "QA forum", is_forum: true };
  const archive = { ...chat, id: -1002, title: "Archive forum" };
  const archiveParent = String(archive.id);
  const api = createTelegramApi({
    token,
    bot,
    chat,
    topicId: 77,
    getChat(chatId) {
      if (chatId === "@archive" || chatId === archiveParent) {
        return archive;
      }
      if (chatId === "-1004") {
        throw new Error("Telegram unavailable");
      }
      return { ...chat, id: Number(chatId), is_forum: chatId === String(chat.id) };
    },
  });
  await withServer(telegramRequestHandler(api.handle), async (apiRoot) =>
    withTempDir("openclaw-telegram-forum-", async (workspace) => {
      const mock = await startQaMockOpenAiServer();
      const owner = createQaGatewayChild();
      try {
        const gateway = await owner.start(
          telegramGatewayOptions({
            workspace,
            apiRoot,
            command: {
              executablePath: process.execPath,
              argsPrefix: [path.resolve(import.meta.dirname, "../../../../dist/index.js")],
            },
            providerMode: "mock-openai",
            providerBaseUrl: `${mock.baseUrl}/v1`,
            telegram: telegramProofChannel(apiRoot, token, {
              commands: { native: false },
              actions: { manageForumTopics: true, deleteForumTopic: true },
              groups: { "-1001": {}, [archiveParent]: {}, "-1005": { enabled: false } },
            }),
            mutateConfig: (cfg) => {
              bindTelegramProof(cfg);
              cfg.agents!.entries!.ops = { workspace: path.join(workspace, "ops") };
              cfg.bindings!.push(
                {
                  agentId: "qa",
                  match: {
                    channel: "telegram",
                    accountId: "proof",
                    peer: { kind: "direct", id: "456" },
                  },
                },
                {
                  agentId: "ops",
                  match: {
                    channel: "telegram",
                    accountId: "proof",
                    peer: { kind: "direct", id: "tg:proof:456:77" },
                  },
                },
                {
                  agentId: "qa",
                  match: {
                    channel: "telegram",
                    accountId: "proof",
                    peer: { kind: "group", id: "-1001" },
                  },
                },
                {
                  agentId: "ops",
                  match: {
                    channel: "telegram",
                    accountId: "proof",
                    peer: { kind: "group", id: "tg:proof:group:-1001:7" },
                  },
                },
              );
              return cfg;
            },
          }),
        );
        let request = 0;
        const act = (action: string, params: Record<string, unknown>) =>
          gateway.call("message.action", {
            channel: "telegram",
            accountId: "proof",
            agentId: "qa",
            action,
            params,
            conversationReadOrigin: "direct-operator",
            idempotencyKey: `forum-${++request}`,
          });
        const to = String(chat.id);
        const catalog = () => gateway.call("conversations.list", { agentId: "qa" });
        const scoped = expect.objectContaining({
          channel: "telegram",
          accountId: "proof",
          threadId: "77",
        });
        expect(await catalog()).not.toMatchObject({
          conversations: expect.arrayContaining([scoped]),
        });
        const list = (agentId = "qa", parent = to) =>
          gateway.call("conversations.list", {
            agentId,
            channel: "telegram",
            threads: { accountId: "proof", parent },
          });
        const start = api.calls.length;
        for (const parent of [`${to}:topic:7`, "-1005", "-1003"]) {
          await expect(list("qa", parent)).rejects.toMatchObject({
            cause: { gatewayCode: "INVALID_REQUEST" },
          });
        }
        expect(
          api.calls
            .slice(start)
            .filter(({ method }) => method === "getChat")
            .map(({ body }) => String(body.chat_id)),
        ).toEqual(["-1003"]);
        await expect(list("qa", "-1004")).rejects.toMatchObject({
          cause: { gatewayCode: "UNAVAILABLE" },
        });
        const bound = {
          conversations: [
            { target: "-1001:topic:7", threadId: "7", thread: { source: "binding" } },
          ],
        };
        expect(await list("qa", "456")).toMatchObject({ conversations: [] });
        expect(await list("ops", "456")).toMatchObject({
          conversations: [
            { target: "456:topic:77", threadId: "77", thread: { source: "binding" } },
          ],
        });
        expect(await list()).toMatchObject({ conversations: [] });
        expect(await list("ops")).toMatchObject(bound);
        const created = await act("topic-create", { to, name: "Builds" });
        expect(created).toMatchObject({ ok: true, topicId: 77 });
        expect(await list("ops")).toMatchObject(bound);
        expect(created).not.toHaveProperty("threadDiscoveryWarning");
        expect(await catalog()).toMatchObject({ conversations: expect.arrayContaining([scoped]) });
        expect(await list()).toMatchObject({
          threads: { parent: to, partial: true, hasMore: false },
          conversations: [{ accountId: "proof", target: "-1001:topic:77", label: "Builds" }],
        });
        const topic = { to: `${to}:topic:77` };
        await act("topic-edit", { to, threadId: 77, name: "Deploys" });
        await act("send", { ...topic, message: "Ready" });
        await act("thread-close", topic);
        expect(await list()).toMatchObject({
          conversations: [{ target: "-1001:topic:77", label: "Deploys", thread: { closed: true } }],
        });
        await act("thread-reopen", topic);
        expect(await list()).toMatchObject({ conversations: [{ thread: { closed: false } }] });
        await expect(act("thread-hide", topic)).rejects.toThrow(/General/);
        await act("thread-hide", { to: `${to}:topic:1` });
        expect(await act("thread-unhide", { to: `${to}:topic:1` })).toMatchObject({
          closed: true,
          hidden: false,
        });
        const prefix = new URL(apiRoot.replace(/\/+$/u, "") + "/").href;
        const endpoint = createHash("sha256").update(prefix).digest("hex").slice(0, 32);
        const confirmDelete = `proof:-1001:topic:77:api:${endpoint}`;
        await expect(act("thread-delete", topic)).rejects.toThrow(
          "--confirm-delete " + confirmDelete,
        );
        const general = expect.objectContaining({
          channel: "telegram",
          accountId: "proof",
          target: "telegram:-1001",
          threadId: "1",
        });
        expect(await catalog()).toMatchObject({
          conversations: expect.arrayContaining([scoped, general]),
        });
        await act("thread-delete", { ...topic, confirmDelete });
        const remaining = (await list()) as { conversations: { target: string }[] };
        expect(remaining.conversations.map((row) => row.target)).not.toContain(topic.to);
        expect(await catalog()).toMatchObject({ conversations: [general] });
        const importBatch = (apply: boolean, id = "78", parent = to) =>
          gateway.call("conversations.list", {
            agentId: "qa",
            channel: "telegram",
            threads: {
              accountId: "proof",
              parent,
              import: { apply, entries: [{ id, name: "Archive" }, { id }, { id: "79" }] },
            },
          });
        for (const [id, reason] of [
          ["77", /deleted/],
          ["https://t.me/c/12345678901/88", /selected chat/],
        ] as const) {
          await expect(importBatch(true, id)).rejects.toMatchObject({
            cause: { gatewayCode: "INVALID_REQUEST", message: expect.stringMatching(reason) },
          });
        }
        expect(await importBatch(false)).toMatchObject({
          threads: {
            import: {
              targets: ["-1001:topic:78", "-1001:topic:79"],
              duplicates: 1,
              alreadyKnown: 0,
              applied: false,
            },
          },
        });
        // The first forum has spent its shared group budget. A lookup must give
        // retry guidance without sending another request or blocking the other forum.
        const callsToFirst = () => api.calls.filter(({ body }) => String(body.chat_id) === to);
        const beforeBusy = callsToFirst();
        await expect(list()).rejects.toThrow(
          /Telegram topic lookup is busy\. Retry in \d+ seconds?/,
        );
        expect(callsToFirst()).toEqual(beforeBusy);

        const archiveBatch = (apply: boolean) => importBatch(apply, "78", archiveParent);
        expect(await archiveBatch(false)).toMatchObject({
          threads: {
            import: {
              targets: ["-1002:topic:78", "-1002:topic:79"],
              duplicates: 1,
              alreadyKnown: 0,
              applied: false,
            },
          },
        });
        expect(await list("qa", archiveParent)).not.toMatchObject({
          conversations: expect.arrayContaining([
            expect.objectContaining({ target: "-1002:topic:78" }),
          ]),
        });
        expect(await archiveBatch(true)).toMatchObject({ threads: { import: { applied: true } } });
        expect(await archiveBatch(true)).toMatchObject({
          threads: { import: { alreadyKnown: 2 } },
        });
        expect(await list("qa", archiveParent)).toMatchObject({
          conversations: expect.arrayContaining([
            expect.objectContaining({
              target: "-1002:topic:78",
              label: "Archive",
              thread: expect.objectContaining({ source: "imported" }),
            }),
          ]),
        });
        // The first forum is still rate-limited. Resolve the alias in the
        // other forum and verify the numeric destination at every boundary.
        await act("send", { to: "@archive:topic:86", message: "Alias" });
        expect(api.calls).toContainEqual({
          method: "getChat",
          body: expect.objectContaining({ chat_id: "@archive" }),
        });
        expect(await catalog()).toMatchObject({
          conversations: expect.arrayContaining([
            expect.objectContaining({
              channel: "telegram",
              accountId: "proof",
              kind: "group",
              target: "telegram:-1002:topic:86",
              threadId: "86",
            }),
          ]),
        });
        expect(await list("qa", archiveParent)).toMatchObject({
          conversations: expect.arrayContaining([
            expect.objectContaining({ target: "-1002:topic:86" }),
          ]),
        });
        expect(callsToFirst()).toEqual(beforeBusy);
        expect(
          api.calls
            .filter(({ method }) => method.includes("ForumTopic") || method === "sendMessage")
            .map(({ method, body }) => [method, String(body.chat_id), body.message_thread_id]),
        ).toEqual([
          ["createForumTopic", to, undefined],
          ["editForumTopic", to, 77],
          ["sendMessage", to, 77],
          ["closeForumTopic", to, 77],
          ["reopenForumTopic", to, 77],
          ["hideGeneralForumTopic", to, undefined],
          ["unhideGeneralForumTopic", to, undefined],
          ["deleteForumTopic", to, 77],
          ["sendMessage", archiveParent, 86],
        ]);
      } finally {
        await settleTelegramCleanup(
          () => stopQaGatewayFixture(owner),
          () => mock.stop(),
        );
      }
    }),
  );
}, 180_000);
