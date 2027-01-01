import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { buffer as readRequest } from "node:stream/consumers";
import { withServer, withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, test } from "vitest";
import {
  createQaGatewayChild,
  startQaMockOpenAiServer,
} from "../../../../extensions/qa-lab/api.js";
import type { SessionsListResult } from "../../../../src/gateway/session-utils.types.js";
import { ignoreMissingPath } from "../../../../src/infra/errno.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import {
  bindTelegramProof,
  createTelegramApi,
  settleTelegramCleanup,
  succeedTelegram,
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
  const alias = "@archive_forum";
  const inbox = { id: -1006, type: "supergroup", title: "QA inbox", is_direct_messages: true };
  const inboxTarget = String(inbox.id) + ":direct-topic:42";
  const archiveTopic = `${archiveParent}:topic:77`;
  const api = createTelegramApi({
    token,
    bot,
    chat,
    topicId: 77,
    getChat(chatId) {
      if (chatId === String(inbox.id)) {
        return inbox;
      }
      if (chatId === archiveParent || chatId === alias) {
        return archive;
      }
      if (chatId === "-1004") {
        throw new Error("Telegram unavailable");
      }
      return { ...chat, id: Number(chatId), is_forum: chatId === String(chat.id) };
    },
  });
  const methods: string[] = [];
  const documents: Array<{ chatId: string; threadId: string; content: string }> = [];
  const handle = telegramRequestHandler(async (req, res) => {
    const method = req.url?.split("/").at(-1) ?? "";
    if (method !== "getUpdates") {
      methods.push(method);
    }
    if (req.url === "/bot" + token + "/sendPoll") {
      const body = JSON.parse((await readRequest(req)).toString("utf8")) as Record<string, unknown>;
      api.calls.push({ method, body });
      succeedTelegram(res, {
        message_id: 21_000,
        date: 1_754_000_000,
        chat: archive,
        message_thread_id: body.message_thread_id,
        is_topic_message: true,
        poll: {
          id: "archive-poll",
          question: "Ship?",
          type: "regular",
          options: ["Yes", "No"].map((text) => ({ text, voter_count: 0 })),
          total_voter_count: 0,
          is_closed: false,
          is_anonymous: true,
          allows_multiple_answers: false,
          allows_revoting: true,
          members_only: false,
        },
      });
      return;
    }
    if (req.url !== "/bot" + token + "/sendDocument") {
      return api.handle(req, res);
    }
    const form = await new Response(new Uint8Array(await readRequest(req)), {
      headers: { "content-type": String(req.headers["content-type"]) },
    }).formData();
    const reference = form.get("document");
    const file =
      typeof reference === "string" && reference.startsWith("attach://")
        ? form.get(reference.slice("attach://".length))
        : undefined;
    const [chatId, ...otherChats] = form.getAll("chat_id");
    const [threadId, ...otherThreads] = form.getAll("message_thread_id");
    if (
      !(file instanceof File) ||
      typeof chatId !== "string" ||
      typeof threadId !== "string" ||
      otherChats.length ||
      otherThreads.length
    ) {
      throw new Error("Expected one multipart document with a single chat and thread");
    }
    documents.push({ chatId, threadId, content: await file.text() });
    succeedTelegram(res, {
      message_id: 20_000 + documents.length,
      date: 1_754_000_000,
      chat: archive,
      message_thread_id: 77,
      is_topic_message: true,
      document: { file_id: "qa-file", file_unique_id: "qa-file", file_name: file.name },
    });
  });
  await withServer(handle, async (apiRoot) =>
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
              groups: {
                "-1001": {},
                [archiveParent]: {},
                [inbox.id]: {},
                "-1005": { enabled: false },
              },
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
        expect(await list()).toMatchObject({
          threads: { parent: to, partial: true, hasMore: false },
          conversations: [{ accountId: "proof", target: "-1001:topic:77", label: "Builds" }],
        });
        for (const method of ["send", "poll"] as const) {
          await expect(
            gateway.call(method, {
              channel: "telegram",
              accountId: "proof",
              to,
              threadId: archiveParent + ":topic:77",
              idempotencyKey: "cross-forum-" + method,
              ...(method === "send"
                ? { agentId: "qa", message: "Wrong forum" }
                : { question: "Ship?", options: ["Yes", "No"] }),
            }),
          ).rejects.toMatchObject({
            cause: {
              gatewayCode: "INVALID_REQUEST",
              message: expect.stringContaining("scoped to the selected chat"),
            },
          });
        }

        const topic = { to: `${to}:topic:77` };
        await act("topic-edit", { target: to, threadId: 77, name: "Deploys" });
        await act("send", { ...topic, message: "Ready" });
        const send = (target: string, threadId: string, message: string, sessionKey?: string) =>
          gateway.call("send", {
            channel: "telegram",
            agentId: "qa",
            accountId: "proof",
            to: target,
            threadId,
            message,
            sessionKey,
            idempotencyKey: "forum-" + message,
          });
        const savedTopic = async () => {
          const { sessions } = (await gateway.call("sessions.list", {
            agentId: "qa",
            limit: 100,
          })) as SessionsListResult;
          const matches = sessions.filter(
            (row) =>
              row.lastChannel === "telegram" &&
              row.lastAccountId === "proof" &&
              row.lastTo === "telegram:" + archiveTopic &&
              String(row.lastThreadId) === "77",
          );
          expect(matches).toHaveLength(1);
          return matches[0]!.key;
        };
        await send(archiveParent, "77", "Seed");
        const sessionKey = await savedTopic();
        const aliasStart = api.calls.length;
        await send(alias, archiveTopic, "Alias", sessionKey);
        expect(api.calls.slice(aliasStart)).toContainEqual(
          expect.objectContaining({
            method: "getChat",
            body: expect.objectContaining({ chat_id: alias }),
          }),
        );
        expect(await savedTopic()).toBe(sessionKey);
        await send(alias, "77", "Bare alias", sessionKey);
        expect(await savedTopic()).toBe(sessionKey);
        const { runId } = (await gateway.call("agent", {
          sessionKey,
          deliver: true,
          replyChannel: "telegram",
          message: "Reply with exactly `FORUM-REPLY`.",
          idempotencyKey: "forum-reply",
        })) as { runId: string };
        expect(
          await gateway.call("agent.wait", { runId, timeoutMs: 30_000 }, { timeoutMs: 35_000 }),
        ).toMatchObject({ status: "ok" });
        await expect
          .poll(
            () =>
              api.calls
                .slice(aliasStart)
                .filter(({ method }) => method === "sendMessage")
                .map(({ body }) => [body.text, String(body.chat_id), body.message_thread_id]),
            { timeout: 30_000 },
          )
          .toEqual([
            ["Alias", archiveParent, 77],
            ["Bare alias", archiveParent, 77],
            ["FORUM-REPLY", archiveParent, 77],
          ]);
        expect(await savedTopic()).toBe(sessionKey);
        const inboxStart = api.calls.length;
        await send(inboxTarget, "77", "Inbox");
        await act("send", { to: inboxTarget, messageThreadId: 77, message: "Native inbox" });
        await expect(
          gateway.call("poll", {
            channel: "telegram",
            accountId: "proof",
            to: inboxTarget,
            threadId: "77",
            question: "Ship?",
            options: ["Yes", "No"],
            idempotencyKey: "inbox-poll",
          }),
        ).rejects.toThrow(/polls are not supported in channel Direct Messages/);
        const inboxWrites = api.calls
          .slice(inboxStart)
          .filter(({ method }) => method === "sendMessage" || method === "sendPoll");
        expect(inboxWrites).toMatchObject(
          ["Inbox", "Native inbox"].map((text) => ({
            method: "sendMessage",
            body: { text, direct_messages_topic_id: 42 },
          })),
        );
        for (const { body } of inboxWrites) {
          expect(String(body.chat_id)).toBe(String(inbox.id));
          expect(body).not.toHaveProperty("message_thread_id");
        }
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
        await act("thread-delete", { ...topic, confirmDelete });
        const remaining = (await list()) as { conversations: { target: string }[] };
        expect(remaining.conversations.map((row) => row.target)).not.toContain(topic.to);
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
        expect(
          api.calls
            .filter(
              ({ method }) =>
                method.includes("ForumTopic") || method === "sendMessage" || method === "sendPoll",
            )
            .map(({ method, body }) => [method, String(body.chat_id), body.message_thread_id]),
        ).toEqual([
          ["createForumTopic", to, undefined],
          ["editForumTopic", to, 77],
          ["sendMessage", to, 77],
          ["sendMessage", archiveParent, 77],
          ["sendMessage", archiveParent, 77],
          ["sendMessage", archiveParent, 77],
          ["sendMessage", archiveParent, 77],
          ["sendMessage", String(inbox.id), undefined],
          ["sendMessage", String(inbox.id), undefined],
          ["closeForumTopic", to, 77],
          ["reopenForumTopic", to, 77],
          ["hideGeneralForumTopic", to, undefined],
          ["unhideGeneralForumTopic", to, undefined],
          ["deleteForumTopic", to, 77],
        ]);
        const upload = (method: "send" | "message.action", threadId: string) => {
          const params = {
            to: alias,
            threadId,
            buffer: Buffer.from("Build report").toString("base64"),
            filename: "build.txt",
            contentType: "text/plain",
            forceDocument: true,
          };
          return method === "send"
            ? gateway.call("send", {
                channel: "telegram",
                accountId: "proof",
                agentId: "qa",
                ...params,
                idempotencyKey: "document-" + threadId,
              })
            : act("send", params);
        };
        const files = () =>
          fs
            .readdir(path.join(gateway.tempRoot, "state", "media", "outbound"))
            .catch(ignoreMissingPath);
        const before = (await files()) ?? [];
        for (const method of ["send", "message.action"] as const) {
          const startMethod = methods.length;
          await expect(upload(method, to + ":topic:77")).rejects.toMatchObject({
            cause: { message: expect.stringContaining("belongs to another chat") },
          });
          expect(methods.slice(startMethod)).toEqual(["getChat"]);
          expect((await files()) ?? []).toEqual(before);
        }
        for (const method of ["send", "message.action"] as const) {
          const startMethod = methods.length;
          await upload(method, archiveTopic);
          expect(methods.slice(startMethod)).toEqual(["getChat", "sendDocument"]);
        }
        const delivered = { chatId: archiveParent, threadId: "77", content: "Build report" };
        expect(documents).toEqual([delivered, delivered]);

        const pollStart = api.calls.length;
        const poll = { to: archiveParent, question: "Ship?", answers: ["Yes", "No"] };
        const invalid = { cause: { gatewayCode: "INVALID_REQUEST" } };
        await expect(send(archiveParent, "7.7e1", "Invalid transport")).rejects.toMatchObject(
          invalid,
        );
        await expect(
          gateway.call("poll", {
            channel: "telegram",
            accountId: "proof",
            to: archiveParent,
            threadId: "77.0",
            question: poll.question,
            options: poll.answers,
            idempotencyKey: "invalid-poll",
          }),
        ).rejects.toMatchObject(invalid);
        await expect(
          act("poll", { ...poll, messageThreadId: "77.000000000000001", threadId: "78" }),
        ).rejects.toThrow(/positive integer/);
        const writes = () =>
          api.calls.slice(pollStart).filter(({ method }) => method.startsWith("send"));
        expect(writes()).toEqual([]);
        await act("poll", { ...poll, messageThreadId: "77.0", threadId: "78" });
        expect(
          writes().map(({ method, body }) => [
            method,
            String(body.chat_id),
            body.message_thread_id,
            body.question,
          ]),
        ).toEqual([["sendPoll", archiveParent, 77, poll.question]]);
      } finally {
        await settleTelegramCleanup(
          () => stopQaGatewayFixture(owner),
          () => mock.stop(),
        );
      }
    }),
  );
}, 180_000);
