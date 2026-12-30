import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { telegramBotSettings } from "./bot-settings-adapter.js";
import { setTelegramReadsAllGroupMessages } from "./bot-settings.js";

let close: (() => void) | undefined;
afterEach(() => close?.());

async function readBody(request: IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of request) {
    body += String(chunk);
  }
  return body ? JSON.parse(body) : {};
}

async function startBotApi(
  mode: "applies" | "ignores" | "rejects",
  onCheck?: () => void,
  onChange?: () => void,
) {
  const changes: unknown[] = [];
  let readsAll = false;
  const server = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      const isChange = request.url?.endsWith("/setMySettings") === true;
      if (!isChange) {
        onCheck?.();
      }
      if (isChange) {
        onChange?.();
        changes.push(body);
        if (mode === "applies") {
          readsAll = (body as { can_read_all_group_messages: boolean }).can_read_all_group_messages;
        }
      }
      const rejected = isChange && mode === "rejects";
      response.writeHead(rejected ? 400 : 200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          rejected
            ? { ok: false, error_code: 400, description: "Bad Request: settings refused" }
            : {
                ok: true,
                result: isChange
                  ? true
                  : {
                      id: 1,
                      is_bot: true,
                      first_name: "Bot",
                      username: "fixture_bot",
                      can_read_all_group_messages: readsAll,
                    },
              },
        ),
      );
    })();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  close = () => server.close();
  const apiRoot = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { connection: { apiRoot, includeWebhookInfo: false }, changes };
}

it("sends only the privacy setting and confirms it", async () => {
  const { connection, changes } = await startBotApi("applies");
  await setTelegramReadsAllGroupMessages({ token: "123:test", readAll: true, connection });
  expect(changes).toEqual([{ can_read_all_group_messages: true }]);
});

it.each(["write", "verification"] as const)(
  "does not confirm a late settings %s",
  async (phase) => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const onCheck = vi.fn(() => {
      now.mockReturnValue(4_000);
    });
    try {
      const { connection, changes } = await startBotApi("applies", onCheck, () => {
        now.mockReturnValue(phase === "write" ? 4_000 : 3_500);
      });
      await expect(
        setTelegramReadsAllGroupMessages({
          token: "123:test",
          readAll: true,
          connection: {
            ...connection,
            cfg: { timeouts: { "plugin.telegram.bot-settings": 4_000 } },
          },
        }),
      ).rejects.toThrow(/timed out.*\/setprivacy/);
      expect(changes).toEqual([{ can_read_all_group_messages: true }]);
      expect(onCheck).toHaveBeenCalledTimes(phase === "write" ? 0 : 1);
    } finally {
      now.mockRestore();
    }
  },
);

it.each([
  ["ignores", /Telegram still reports the old setting.*\/setprivacy → Disable/],
  ["rejects", /settings refused.*\/setprivacy → Disable/],
] as const)("fails with BotFather steps when Telegram %s the change", async (mode, message) => {
  const { connection } = await startBotApi(mode);
  await expect(
    setTelegramReadsAllGroupMessages({ token: "123:test", readAll: true, connection }),
  ).rejects.toThrow(message);
});

it("describes the bot without changing it, then applies only the approved setting", async () => {
  const { connection, changes } = await startBotApi("applies");
  const change = {
    cfg: { channels: { telegram: { botToken: "123:test", apiRoot: connection.apiRoot } } },
    setting: "read_all_group_messages",
    enabled: true,
  };
  await expect(telegramBotSettings.describe(change)).resolves.toMatchObject({
    accountId: "default",
    botId: "1",
    description: expect.stringContaining("Let @fixture_bot"),
  });
  expect(changes).toEqual([]);
  await expect(
    telegramBotSettings.apply({ ...change, botId: "1", assertCurrent: () => {} }),
  ).resolves.toMatchObject({
    summary: expect.stringContaining("privacy mode is now off for @fixture_bot"),
  });
  expect(changes).toEqual([{ can_read_all_group_messages: true }]);
});

it.each([
  ["an unknown setting", "allows_users_to_create_topics", true, /no bot setting named/],
  ["a disabled account", "read_all_group_messages", false, /is not enabled/],
] as const)("refuses %s without calling Telegram", async (_name, setting, enabled, message) => {
  const { connection, changes } = await startBotApi("applies");
  await expect(
    telegramBotSettings.apply({
      cfg: {
        channels: { telegram: { enabled, botToken: "123:test", apiRoot: connection.apiRoot } },
      },
      setting,
      enabled: true,
      botId: "1",
      assertCurrent: () => {},
    }),
  ).rejects.toThrow(message);
  expect(changes).toEqual([]);
});

it("refuses to change a different bot from the one that was approved", async () => {
  const { connection, changes } = await startBotApi("applies");
  await expect(
    telegramBotSettings.apply({
      cfg: { channels: { telegram: { botToken: "123:test", apiRoot: connection.apiRoot } } },
      setting: "read_all_group_messages",
      enabled: true,
      botId: "2",
      assertCurrent: () => {},
    }),
  ).rejects.toThrow(/not the bot that was approved/);
  expect(changes).toEqual([]);
});

it("refuses an account whose token belongs to another account", async () => {
  const { connection, changes } = await startBotApi("applies");
  const account = { botToken: "123:test", apiRoot: connection.apiRoot };
  await expect(
    telegramBotSettings.describe({
      cfg: { channels: { telegram: { accounts: { alerts: account, work: account } } } },
      accountId: "work",
      setting: "read_all_group_messages",
      enabled: true,
    }),
  ).rejects.toThrow(/shares a token with account "alerts"/);
  expect(changes).toEqual([]);
});

it.each(["alerts", "!!!"])("refuses the unknown account name %s", async (accountId) => {
  const { connection, changes } = await startBotApi("applies");
  await expect(
    telegramBotSettings.describe({
      cfg: { channels: { telegram: { botToken: "123:test", apiRoot: connection.apiRoot } } },
      accountId,
      setting: "read_all_group_messages",
      enabled: true,
    }),
  ).rejects.toThrow(`no Telegram account "${accountId}". Choose one of: default`);
  expect(changes).toEqual([]);
});

it("changes nothing when the request is stopped while the bot is being checked", async () => {
  const run = new AbortController();
  const { connection, changes } = await startBotApi("applies", () => run.abort());
  await expect(
    telegramBotSettings.apply({
      cfg: { channels: { telegram: { botToken: "123:test", apiRoot: connection.apiRoot } } },
      setting: "read_all_group_messages",
      enabled: true,
      botId: "1",
      assertCurrent: () => run.signal.throwIfAborted(),
    }),
  ).rejects.toThrow(/aborted/);
  expect(changes).toEqual([]);
});
