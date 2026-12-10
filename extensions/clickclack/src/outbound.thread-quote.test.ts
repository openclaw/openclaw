import fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it } from "vitest";
import { clickClackPlugin } from "./channel.js";
import { sendClickClackMedia, sendClickClackText } from "./outbound.js";
import type { ClickClackMessage, CoreConfig } from "./types.js";

type RecordedRequest = { method: string; path: string; body?: Record<string, unknown> };

function makeConfig(apiBaseUrl: string): CoreConfig {
  return {
    channels: {
      clickclack: {
        baseUrl: apiBaseUrl,
        apiBaseUrl,
        token: "test-token-placeholder",
        workspace: "wsp_1",
      },
    },
  };
}

async function withClickClackServer(
  run: (ctx: {
    cfg: CoreConfig;
    requests: RecordedRequest[];
    messages: Map<string, ClickClackMessage>;
  }) => Promise<void>,
) {
  const requests: RecordedRequest[] = [];
  const messages = new Map<string, ClickClackMessage>([
    [
      "msg_dm_root",
      {
        id: "msg_dm_root",
        workspace_id: "wsp_1",
        direct_conversation_id: "dm_1",
        author_id: "usr_bot",
        thread_root_id: "msg_dm_root",
        body: "DM root",
        body_format: "markdown",
        created_at: "2026-12-10T00:00:00Z",
      },
    ],
    [
      "msg_dm_reply",
      {
        id: "msg_dm_reply",
        workspace_id: "wsp_1",
        direct_conversation_id: "dm_1",
        author_id: "usr_1",
        parent_message_id: "msg_dm_root",
        thread_root_id: "msg_dm_root",
        body: "DM thread reply",
        body_format: "markdown",
        created_at: "2026-12-10T00:00:01Z",
      },
    ],
    [
      "msg_ch_reply",
      {
        id: "msg_ch_reply",
        workspace_id: "wsp_1",
        channel_id: "chn_1",
        author_id: "usr_1",
        parent_message_id: "msg_ch_root",
        thread_root_id: "msg_ch_root",
        body: "Channel thread reply",
        body_format: "markdown",
        created_at: "2026-12-10T00:00:02Z",
      },
    ],
    [
      "msg_other_dm_reply",
      {
        id: "msg_other_dm_reply",
        workspace_id: "wsp_1",
        direct_conversation_id: "dm_other",
        author_id: "usr_2",
        parent_message_id: "msg_other_root",
        thread_root_id: "msg_other_root",
        body: "Other DM thread reply",
        body_format: "markdown",
        created_at: "2026-12-10T00:00:03Z",
      },
    ],
  ]);
  let seq = 0;

  const server = createServer((req, res) => {
    void buffer(req).then((raw) => {
      const pathname = new URL(req.url!, "http://fixture.invalid").pathname;
      const isJson = req.headers["content-type"]?.includes("application/json");
      const body =
        isJson && raw.length > 0
          ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>)
          : undefined;
      requests.push({ method: req.method ?? "GET", path: pathname, body });
      const sendJson = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.method === "POST" && pathname === "/api/dms") {
        const memberIds = Array.isArray(body?.member_ids) ? body.member_ids : [];
        sendJson(200, { conversation: { id: memberIds[0] === "usr_2" ? "dm_other" : "dm_1" } });
        return;
      }
      if (req.method === "GET" && pathname === "/api/workspaces/wsp_1/channels") {
        sendJson(200, {
          channels: [
            {
              id: "chn_1",
              route_id: "chn_1",
              workspace_id: "wsp_1",
              name: "general",
              kind: "public",
              created_at: "2026-12-10T00:00:00Z",
            },
          ],
        });
        return;
      }
      if (req.method === "GET" && pathname.startsWith("/api/messages/")) {
        const id = decodeURIComponent(pathname.slice("/api/messages/".length));
        const found = messages.get(id);
        sendJson(found ? 200 : 404, found ? { message: found } : { error: "not found" });
        return;
      }
      if (req.method === "POST" && pathname === "/api/uploads") {
        sendJson(200, {
          upload: {
            id: "upl_1",
            workspace_id: "wsp_1",
            owner_id: "usr_bot",
            filename: "note.txt",
            content_type: "text/plain",
            byte_size: 4,
            width: 0,
            height: 0,
            duration_ms: 0,
            created_at: "2026-12-10T00:00:04Z",
          },
        });
        return;
      }
      if (req.method === "POST" && pathname.endsWith("/attachments")) {
        sendJson(200, { ok: true });
        return;
      }
      const textBody = typeof body?.body === "string" ? body.body : "";
      const dmMatch = /^\/api\/dms\/([^/]+)\/messages$/u.exec(pathname);
      const chMatch = /^\/api\/channels\/([^/]+)\/messages$/u.exec(pathname);
      if (req.method === "POST" && (dmMatch || chMatch)) {
        const quotedId =
          typeof body?.quoted_message_id === "string" ? body.quoted_message_id : undefined;
        if (quotedId) {
          const quoted = messages.get(quotedId);
          const inSameScope =
            quoted &&
            !quoted.parent_message_id &&
            (dmMatch
              ? quoted.direct_conversation_id === dmMatch[1]
              : quoted.channel_id === chMatch?.[1]);
          if (!inSameScope) {
            sendJson(400, {
              error: "quoted message is not in this channel, conversation, or thread",
            });
            return;
          }
        }
        const id = `msg_out_${++seq}`;
        const created: ClickClackMessage = {
          id,
          workspace_id: "wsp_1",
          ...(dmMatch ? { direct_conversation_id: dmMatch[1] } : { channel_id: chMatch?.[1] }),
          author_id: "usr_bot",
          thread_root_id: id,
          body: textBody,
          body_format: "markdown",
          created_at: "2026-12-10T00:00:05Z",
        };
        messages.set(id, created);
        sendJson(200, { message: created });
        return;
      }
      const threadMatch = /^\/api\/messages\/([^/]+)\/thread\/replies$/u.exec(pathname);
      if (req.method === "POST" && threadMatch) {
        const rootId = decodeURIComponent(threadMatch[1]);
        const id = `msg_reply_${++seq}`;
        const created: ClickClackMessage = {
          id,
          workspace_id: "wsp_1",
          ...(rootId === "msg_dm_root"
            ? { direct_conversation_id: "dm_1" }
            : { channel_id: "chn_1" }),
          author_id: "usr_bot",
          parent_message_id: rootId,
          thread_root_id: rootId,
          body: textBody,
          body_format: "markdown",
          created_at: "2026-12-10T00:00:06Z",
        };
        messages.set(id, created);
        sendJson(200, { message: created });
        return;
      }
      sendJson(404, { error: "unknown route" });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  try {
    await run({ cfg: makeConfig(`http://127.0.0.1:${port}`), requests, messages });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

describe("ClickClack thread-reply quote scope handling", () => {
  it("routes DM text and channel media replies quoting a thread reply into that thread", async () => {
    await withClickClackServer(async ({ cfg, requests, messages }) => {
      const dmResult = await sendClickClackText({
        cfg,
        to: "dm:usr_1",
        text: "DM thread answer",
        replyToId: "msg_dm_reply",
      });
      expect(dmResult).toEqual({ messageId: "msg_reply_1" });
      expect(messages.get("msg_reply_1")?.thread_root_id).toBe("msg_dm_root");
      expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        "POST /api/dms",
        "POST /api/dms/dm_1/messages",
        "GET /api/messages/msg_dm_reply",
        "POST /api/messages/msg_dm_root/thread/replies",
      ]);

      requests.length = 0;
      await withTempDir("clickclack-thread-media-", async (dir) => {
        const file = path.join(dir, "note.txt");
        await fs.writeFile(file, "body");
        const receipts: Array<{ threadId?: string }> = [];
        const messageId = await sendClickClackMedia({
          cfg,
          to: "channel:general",
          text: "Channel thread attachment",
          replyToId: "msg_ch_reply",
          mediaUrl: file,
          mediaLocalRoots: [dir],
          onDeliveryResult: ({ receipt }) => {
            receipts.push({ threadId: receipt.threadId });
          },
        });
        expect(messageId).toBe("msg_reply_2");
        expect(messages.get("msg_reply_2")?.thread_root_id).toBe("msg_ch_root");
        expect(receipts).toEqual([{ threadId: "msg_ch_root" }]);
        expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
          "POST /api/uploads",
          "GET /api/workspaces/wsp_1/channels",
          "POST /api/channels/chn_1/messages",
          "GET /api/messages/msg_ch_reply",
          "POST /api/messages/msg_ch_root/thread/replies",
          "POST /api/messages/msg_reply_2/attachments",
        ]);
      });
    });
  });

  it("keeps top-level quotes fast and preserves server errors for cross-conversation or missing quotes", async () => {
    await withClickClackServer(async ({ cfg, requests }) => {
      const topLevel = await sendClickClackText({
        cfg,
        to: "dm:usr_1",
        text: "Top-level quote",
        replyToId: "msg_dm_root",
      });
      expect(topLevel).toEqual({ messageId: "msg_out_1" });
      expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        "POST /api/dms",
        "POST /api/dms/dm_1/messages",
      ]);

      requests.length = 0;
      await expect(
        sendClickClackText({
          cfg,
          to: "dm:usr_1",
          text: "Must not cross into dm_other",
          replyToId: "msg_other_dm_reply",
        }),
      ).rejects.toThrow(/quoted message is not in this channel, conversation, or thread/i);
      expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        "POST /api/dms",
        "POST /api/dms/dm_1/messages",
        "GET /api/messages/msg_other_dm_reply",
      ]);

      await expect(
        sendClickClackText({
          cfg,
          to: "dm:usr_1",
          text: "Missing quote",
          replyToId: "msg_missing",
        }),
      ).rejects.toThrow(/quoted message is not in this channel, conversation, or thread/i);
    });
  });

  it("auto-inherits the active ClickClack thread only for same-conversation implicit sends", () => {
    const resolveAutoThreadId = clickClackPlugin.threading?.resolveAutoThreadId;
    expect(resolveAutoThreadId).toBeTypeOf("function");
    const toolContext = {
      currentChannelProvider: "clickclack",
      currentMessagingTarget: "dm:usr_1",
      currentChannelId: "dm_1",
      currentThreadTs: "msg_dm_root",
    };
    expect(resolveAutoThreadId!({ cfg: {}, to: "dm:usr_1", toolContext })).toBe("msg_dm_root");
    expect(
      resolveAutoThreadId!({ cfg: {}, to: "dm:usr_1", toolContext, replyToId: "msg_explicit" }),
    ).toBeUndefined();
    expect(resolveAutoThreadId!({ cfg: {}, to: "dm:usr_2", toolContext })).toBeUndefined();
    expect(
      resolveAutoThreadId!({
        cfg: {},
        to: "dm:usr_1",
        toolContext: { ...toolContext, currentChannelProvider: "slack" },
      }),
    ).toBeUndefined();
  });
});
