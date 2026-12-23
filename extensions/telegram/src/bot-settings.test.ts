import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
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

async function startBotApi(mode: "applies" | "ignores" | "rejects") {
  const changes: unknown[] = [];
  let readsAll = false;
  const server = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      const isChange = request.url?.endsWith("/setMySettings") === true;
      if (isChange) {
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
  const cfg = { channels: { telegram: { botToken: "123:test", apiRoot } } };
  return { cfg, changes };
}

it("sends only the privacy setting and confirms it", async () => {
  const { cfg, changes } = await startBotApi("applies");
  await setTelegramReadsAllGroupMessages({ cfg, accountId: "default", readAll: true });
  expect(changes).toEqual([{ can_read_all_group_messages: true }]);
});

it.each([
  ["ignores", /Telegram still reports the old setting.*\/setprivacy → Disable/],
  ["rejects", /settings refused.*\/setprivacy → Disable/],
] as const)("fails with BotFather steps when Telegram %s the change", async (mode, message) => {
  const { cfg } = await startBotApi(mode);
  await expect(
    setTelegramReadsAllGroupMessages({ cfg, accountId: "default", readAll: true }),
  ).rejects.toThrow(message);
});
