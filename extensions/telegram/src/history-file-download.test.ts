import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadTelegramHistoryFileAction } from "./history-file-download.js";
import { createTelegramMessageCache } from "./message-cache.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramMessageCacheForTest,
} from "./runtime.test-support.js";

const telegramMedia = vi.hoisted(() => ({
  getFile: vi.fn(),
  resolveMedia: vi.fn(),
  cache: undefined as import("./message-cache.js").TelegramMessageCache | undefined,
}));

vi.mock("./message-cache.js", async (original) => {
  const actual = await original<typeof import("./message-cache.js")>();
  return {
    ...actual,
    createTelegramMessageCache: () => (telegramMedia.cache ??= actual.createTelegramMessageCache()),
  };
});

vi.mock("./send-context.js", async (original) => {
  const actual = await original<typeof import("./send-context.js")>();
  return {
    ...actual,
    withTelegramApiContext: (
      opts: Parameters<typeof actual.withTelegramApiContext>[0],
      operation: Parameters<typeof actual.withTelegramApiContext>[1],
    ) =>
      actual.withTelegramApiContext(
        { ...opts, api: { getFile: telegramMedia.getFile } },
        operation,
      ),
  };
});
vi.mock("./bot/delivery.resolve-media.js", async (original) => ({
  ...(await original<typeof import("./bot/delivery.resolve-media.js")>()),
  resolveMedia: telegramMedia.resolveMedia,
}));

const CHAT = -10081;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

let tempDir: string;
let imagePath: string;
const cfg: OpenClawConfig = {
  channels: {
    telegram: {
      botToken: "999:synthetic-test-token",
      mediaMaxMb: 3,
      groupPolicy: "allowlist",
      groupAllowFrom: ["1"],
      groups: { [CHAT]: { requireMention: true } },
    },
  },
};
let authorityCurrent = true;
const context = {
  assertDirectAdapterHandoff: () => {
    if (!authorityCurrent) {
      throw new Error("Session authority was revoked");
    }
  },
  sessionKey: `agent:main:telegram:group:${CHAT}`,
  requesterAccountId: "default",
  requesterSenderId: "1",
  toolContext: {
    currentChannelProvider: "telegram",
    currentChatType: "group" as const,
    currentChannelId: String(CHAT),
  },
};

async function recordPhoto(messageId: number, fileId: string, fileSize?: number) {
  await createTelegramMessageCache().record({
    accountId: "default",
    chatId: CHAT,
    historyEligible: true,
    providerObservedThread: { scope: "none" },
    msg: {
      message_id: messageId,
      date: 1_736_380_800 + messageId,
      chat: { id: CHAT, type: "supergroup", title: "Synthetic group" },
      from: { id: 1, is_bot: false, first_name: "Participant" },
      photo: [
        {
          file_id: fileId,
          file_unique_id: `${fileId}-unique`,
          width: 1,
          height: 1,
          ...(fileSize !== undefined ? { file_size: fileSize } : {}),
        },
      ],
    },
  });
}

function resolvedImage(fileId: string, size: number) {
  return {
    id: `${fileId}.png`,
    path: imagePath,
    size,
    contentType: "image/png",
    kind: "image",
    fileUniqueId: `${fileId}-unique`,
    savedAt: Date.now(),
  };
}

beforeEach(async () => {
  clearTelegramRuntimeForTest();
  resetTelegramMessageCacheForTest();
  setRuntimeConfigSnapshot(cfg);
  telegramMedia.getFile.mockReset();
  telegramMedia.resolveMedia.mockReset();
  telegramMedia.cache = undefined;
  authorityCurrent = true;
  tempDir = await mkdtemp(path.join(tmpdir(), "telegram-history-file-"));
  imagePath = path.join(tempDir, "photo.png");
  await writeFile(imagePath, PNG);
});

afterEach(async () => {
  clearRuntimeConfigSnapshot();
  clearTelegramRuntimeForTest();
  resetTelegramMessageCacheForTest();
  await rm(tempDir, { recursive: true, force: true });
});

describe("downloadTelegramHistoryFileAction", () => {
  it("fetches unretained history media through getFile within the account size limit", async () => {
    await recordPhoto(18, "fresh-id");
    telegramMedia.getFile.mockResolvedValue({ file_id: "fresh-id", file_path: "photos/1.png" });
    telegramMedia.resolveMedia.mockImplementation(async (params) => {
      await params.ctx.getFile();
      return resolvedImage("fresh-id", PNG.byteLength);
    });

    const result = await downloadTelegramHistoryFileAction(
      { fileId: "telegram:file/fresh-id", messageId: "18" },
      cfg,
      context,
    );

    expect(telegramMedia.getFile).toHaveBeenCalledWith("fresh-id", undefined);
    expect(telegramMedia.resolveMedia).toHaveBeenCalledWith(
      expect.objectContaining({ maxBytes: 3 * 1024 * 1024 }),
    );
    expect(result.content).toContainEqual(expect.objectContaining({ type: "image" }));
    expect(result.details).toMatchObject({ ok: true, messageId: "18", path: imagePath });
    expect(JSON.stringify(result)).not.toContain("synthetic-test-token");
    expect(
      (
        await createTelegramMessageCache().get({
          accountId: "default",
          chatId: CHAT,
          messageId: "18",
        })
      )?.resolvedMedia,
    ).toMatchObject({ id: "fresh-id.png", fileUniqueId: "fresh-id-unique" });
  });

  it.each([
    {
      name: "agents.defaults.mediaMaxMb when Telegram sets no limit",
      telegram: { mediaMaxMb: undefined },
      agentMediaMaxMb: 1,
      fileSize: 2 * 1024 * 1024,
      error:
        "Telegram attachment is larger than the 1MB limit; send a smaller file or share it another way, or an operator can raise agents.defaults.mediaMaxMb.",
    },
    {
      name: "the cloud Bot API 20 MB download limit above a larger setting",
      telegram: { mediaMaxMb: 50 },
      agentMediaMaxMb: undefined,
      fileSize: 30 * 1024 * 1024,
      error: "Telegram Bot API cannot download files larger than 20 MB",
    },
  ])(
    "applies $name before contacting Telegram",
    async ({ telegram, agentMediaMaxMb, fileSize, error }) => {
      const limitedCfg: OpenClawConfig = {
        ...cfg,
        ...(agentMediaMaxMb ? { agents: { defaults: { mediaMaxMb: agentMediaMaxMb } } } : {}),
        channels: { telegram: { ...cfg.channels!.telegram, ...telegram } },
      };
      setRuntimeConfigSnapshot(limitedCfg);
      await recordPhoto(23, "limited-id", fileSize);
      const { resolveMedia } = await vi.importActual<
        typeof import("./bot/delivery.resolve-media.js")
      >("./bot/delivery.resolve-media.js");
      telegramMedia.resolveMedia.mockImplementation(resolveMedia);
      telegramMedia.getFile.mockRejectedValue(new Error("unexpected getFile"));

      const result = await downloadTelegramHistoryFileAction(
        { fileId: "limited-id", messageId: "23" },
        limitedCfg,
        context,
      );

      expect(result.details).toEqual({ ok: false, error });
      expect(telegramMedia.getFile).not.toHaveBeenCalled();
    },
  );

  it("returns oversized images as a saved path instead of inline content", async () => {
    await recordPhoto(19, "large-id");
    telegramMedia.resolveMedia.mockResolvedValue(resolvedImage("large-id", 11 * 1024 * 1024));

    const result = await downloadTelegramHistoryFileAction(
      { fileId: "large-id", messageId: "19" },
      cfg,
      context,
    );

    expect(result.content).not.toContainEqual(expect.objectContaining({ type: "image" }));
    expect(result.details).toMatchObject({
      ok: true,
      path: imagePath,
      media: { mediaUrl: imagePath, outbound: false },
    });
  });

  it("never returns raw download errors, which can embed the bot token", async () => {
    await recordPhoto(21, "failing-id");
    telegramMedia.resolveMedia.mockRejectedValue(
      new Error(
        "Failed to read local Telegram Bot API media from /var/lib/telegram-bot-api/999:synthetic-test-token/photos/1.jpg",
      ),
    );

    const result = await downloadTelegramHistoryFileAction(
      { fileId: "failing-id", messageId: "21" },
      cfg,
      context,
    );

    expect(result.details).toMatchObject({
      ok: false,
      error: "Telegram attachment could not be downloaded.",
    });
    expect(JSON.stringify(result)).not.toContain("synthetic-test-token");
  });

  it.each([
    ["session", /revoked/],
    ["group policy", /not permitted/],
  ] as const)(
    "finishes a download started before %s authority ended and refuses the next one",
    async (owner, refusal) => {
      await recordPhoto(22, "revoked-id");
      telegramMedia.resolveMedia.mockImplementation(async () => {
        if (owner === "session") {
          authorityCurrent = false;
        } else {
          const denied = structuredClone(cfg);
          denied.channels!.telegram!.groups![CHAT] = { enabled: false };
          setRuntimeConfigSnapshot(denied, cfg);
        }
        return resolvedImage("revoked-id", PNG.byteLength);
      });

      const result = await downloadTelegramHistoryFileAction(
        { fileId: "revoked-id", messageId: "22" },
        cfg,
        context,
      );

      expect(result.details).toMatchObject({ ok: true, messageId: "22", path: imagePath });
      expect(
        (
          await createTelegramMessageCache().get({
            accountId: "default",
            chatId: CHAT,
            messageId: "22",
          })
        )?.resolvedMedia,
      ).toMatchObject({ id: "revoked-id.png" });
      await expect(
        downloadTelegramHistoryFileAction({ fileId: "revoked-id", messageId: "22" }, cfg, context),
      ).rejects.toThrow(refusal);
      expect(telegramMedia.resolveMedia).toHaveBeenCalledTimes(1);
    },
  );

  it("does not contact Telegram for a file id outside readable history", async () => {
    await recordPhoto(20, "readable-id");

    const result = await downloadTelegramHistoryFileAction(
      { fileId: "unknown-id", messageId: "20" },
      cfg,
      context,
    );

    expect(result.details).toMatchObject({ ok: false });
    expect(telegramMedia.getFile).not.toHaveBeenCalled();
    expect(telegramMedia.resolveMedia).not.toHaveBeenCalled();
  });
});
