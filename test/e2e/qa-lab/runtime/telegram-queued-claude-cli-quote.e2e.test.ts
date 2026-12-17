import fs from "node:fs/promises";
import path from "node:path";
import { withServer, withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, test } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import {
  bindTelegramProof,
  createTelegramApi,
  telegramGatewayOptions,
  telegramProofChannel,
  telegramRequestHandler,
  readTelegramRequest,
} from "./telegram-gateway.test-support.js";

const chat = { id: -1002468135790, type: "supergroup", title: "CLI quote check", is_forum: true };
const from = { id: 777, is_bot: false, first_name: "QA" };
const bot = { id: 424242, is_bot: true, first_name: "Probe", username: "quoted_probe_bot" };
const token = String(bot.id) + ":" + "A".repeat(35);
const quote = { text: "selected words", position: 7, is_manual: true };
const model = "claude-cli/claude-opus-5";
const threadId = 314;
const fakeClaude = String.raw`#!/usr/bin/env node
const { createInterface } = require("node:readline");
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("2.1.300 (Claude Code)"); process.exit(0); }
if (argv[0] === "auth" && argv[1] === "status") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
  process.exit(0);
}
// Keep only fixed stage names, never argv, environment values, or prompt contents.
const mark = stage => {
  try { require("node:fs").writeFileSync(require("node:path").join(__dirname, stage), ""); } catch {}
};
mark("launched");
if (process.env.FAKE_CLAUDE_API) mark("has-endpoint");
const send = value => console.log(JSON.stringify(value));
const i = argv.indexOf("--session-id");
const sessionId = i >= 0 ? argv[i + 1] : require("node:crypto").randomUUID();
let started = false;
createInterface({ input: process.stdin }).on("line", async line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.type === "control_request") {
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], models: [] } } });
    return;
  }
  if (message.type !== "user" || started) return;
  started = true;
  mark("received-user");
  const matches = [...JSON.stringify(message).matchAll(/Reply exactly: (IDLE-QUOTE|SLOW-QUOTE|QUEUED-QUOTE)/g)];
  const text = matches.at(-1)?.[1] ?? "UNRECOGNIZED-CLI-PROMPT";
  send({ type: "system", subtype: "init", session_id: sessionId, model: "claude-opus-5", tools: [], cwd: process.cwd() });
  const response = await fetch(process.env.FAKE_CLAUDE_API + "/cli-start", { method: "POST", body: JSON.stringify({ text }) });
  if (!response.ok) throw new Error("CLI hold failed");
  await response.text();
  send({ type: "assistant", message: { id: "msg_" + text, role: "assistant", model: "claude-opus-5", content: [{ type: "text", text }] }, session_id: sessionId });
  send({ type: "result", subtype: "success", is_error: false, result: text, session_id: sessionId, duration_ms: 10, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } });
  process.exit(0);
});
`;

async function waitEvent<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out awaiting " + label)), 45_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("preserves selected Telegram forum quote after a queued Claude CLI turn", async () => {
  const api = createTelegramApi({ token, bot, chat, messageId: (n) => 9000 + n });
  const idle = Promise.withResolvers<Record<string, unknown>>();
  const queued = Promise.withResolvers<Record<string, unknown>>();
  const acknowledged = Promise.withResolvers<Record<string, unknown>>();
  const idleStarted = Promise.withResolvers<void>();
  const slowStarted = Promise.withResolvers<void>();
  const releaseSlow = Promise.withResolvers<void>();
  const cliStarts: string[] = [];
  let seq = 100;
  function send(text: string, quoted: boolean) {
    const id = ++seq;
    const date = Math.floor(Date.now() / 1000);
    api.updates.enqueue({
      update_id: id,
      message: {
        message_id: id,
        date,
        from,
        chat,
        text,
        message_thread_id: threadId,
        is_topic_message: true,
        ...(text.startsWith("/followup")
          ? { entities: [{ type: "bot_command", offset: 0, length: 9 }] }
          : {}),
        ...(quoted
          ? {
              reply_to_message: {
                message_id: 50,
                from,
                chat,
                date,
                text: "Before selected words after",
                message_thread_id: threadId,
                is_topic_message: true,
              },
              quote,
            }
          : {}),
      },
    });
    return id;
  }
  const owner = createQaGatewayChild();
  const sends = () => api.calls.filter((x) => x.method === "sendMessage").map((x) => x.body);
  try {
    await withServer(
      telegramRequestHandler(async (req, res) => {
        if (req.url === "/cli-start") {
          const start = JSON.parse(await readTelegramRequest(req)) as Record<string, unknown>;
          cliStarts.push(String(start.text));
          if (start.text === "IDLE-QUOTE") {
            idleStarted.resolve();
          }
          if (start.text === "SLOW-QUOTE") {
            slowStarted.resolve();
            await releaseSlow.promise;
          }
          res.end("release");
          return;
        }
        await api.handle(req, res);
        for (const body of sends()) {
          if (body.text === "IDLE-QUOTE") {
            idle.resolve(body);
          }
          if (body.text === "QUEUED-QUOTE") {
            queued.resolve(body);
          }
          if (String(body.text).includes("queued for a new turn")) {
            acknowledged.resolve(body);
          }
        }
      }),
      async (apiRoot) =>
        withTempDir("telegram-cli-quote-", async (workspace) => {
          const bin = path.join(workspace, "bin");
          await fs.mkdir(bin);
          await fs.writeFile(path.join(bin, "claude"), fakeClaude, { mode: 0o755 });
          await owner.start(
            telegramGatewayOptions({
              workspace,
              apiRoot,
              providerMode: "mock-openai",
              telegram: telegramProofChannel(apiRoot, token, {
                replyToMode: "all",
                streaming: { mode: "off" },
                groupPolicy: "allowlist",
                groupAllowFrom: ["777"],
                allowFrom: ["777"],
                groups: { "*": { requireMention: false } },
              }),
              messages: { groupChat: { visibleReplies: "automatic" } },
              runtimeEnvPatch: {
                PATH: bin + path.delimiter + process.env.PATH,
                FAKE_CLAUDE_API: apiRoot,
              },
              mutateConfig: (cfg) => {
                bindTelegramProof(cfg);
                cfg.plugins!.allow = [...new Set([...(cfg.plugins!.allow ?? []), "anthropic"])];
                (cfg.plugins!.entries ??= {}).anthropic = { enabled: true };
                cfg.agents!.defaults!.model = model;
                (cfg.agents!.defaults!.models ??= {})[model] = {};
                cfg.agents!.defaults!.modelPolicy = { allow: [model] };
                cfg.agents!.entries!.qa = { ...cfg.agents!.entries!.qa, model };
                return cfg;
              },
            }),
          );
          let idleId: number | undefined;
          try {
            // Wait for the long poll after the worker has completed its startup probe.
            await expect
              .poll(
                () =>
                  api.updates.pendingPolls.size > 0 &&
                  api.calls.some(
                    ({ method, body }) => method === "getUpdates" && Number(body.timeout) > 0,
                  ),
                { timeout: 30_000 },
              )
              .toBe(true);
            idleId = send("Reply exactly: IDLE-QUOTE", true);
            await waitEvent(idleStarted.promise, "idle CLI activation");
            const idleSend = await waitEvent(idle.promise, "idle reply");
            expect(idleSend.reply_parameters).toMatchObject({
              message_id: 50,
              quote: quote.text,
              quote_position: 7,
            });
            expect(idleSend.message_thread_id).toBe(threadId);
            send("Reply exactly: SLOW-QUOTE", false);
            await waitEvent(slowStarted.promise, "slow CLI activation");
            send("/followup Reply exactly: QUEUED-QUOTE", true);
            const queueAck = await waitEvent(acknowledged.promise, "queue acknowledgement");
            expect(cliStarts).not.toContain("QUEUED-QUOTE");
            releaseSlow.resolve();
            const queuedSend = await waitEvent(queued.promise, "queued final");
            if (process.env.OPENCLAW_E2E_VERBOSE === "1") {
              console.log(
                "TELEGRAM_CLI_QUOTE_PROOF",
                JSON.stringify({ idleSend, queueAck, queuedSend, cliStarts, sends: sends() }),
              );
            }
            expect(sends().some((entry) => entry.text === "SLOW-QUOTE")).toBe(true);
            expect(queuedSend.message_thread_id).toBe(threadId);
            expect(queuedSend.reply_parameters).toMatchObject({
              message_id: 50,
              quote: quote.text,
              quote_position: 7,
            });
          } catch (error) {
            const methods = api.calls.map((call) => call.method);
            const sent = sends();
            const stages = await fs.readdir(bin).catch(() => [] as string[]);
            const stagesSummary = {
              startupProbe: api.calls.some(
                ({ method, body }) => method === "getUpdates" && body.timeout === 0,
              ),
              polls: methods.filter((method) => method === "getUpdates").length,
              pendingUpdates: api.updates.pendingUpdates.length,
              typing: methods.includes("sendChatAction"),
              pollAdvancedPastIdle: api.calls.some(
                ({ method, body }) =>
                  idleId !== undefined && method === "getUpdates" && Number(body.offset) > idleId,
              ),
              cliLaunched: stages.includes("launched"),
              cliReceivedUser: stages.includes("received-user"),
              cliHasEndpoint: stages.includes("has-endpoint"),
              unrecognized: cliStarts.includes("UNRECOGNIZED-CLI-PROMPT"),
              cliStarts: cliStarts.length,
              idleStarted: cliStarts.includes("IDLE-QUOTE"),
              slowStarted: cliStarts.includes("SLOW-QUOTE"),
              queuedStarted: cliStarts.includes("QUEUED-QUOTE"),
              sends: sent.length,
              idleSent: sent.some((body) => body.text === "IDLE-QUOTE"),
              queuedSent: sent.some((body) => body.text === "QUEUED-QUOTE"),
            };
            // The default E2E reporter suppresses console output, even on failures.
            const diagnostic = `TELEGRAM_CLI_QUOTE_FAILURE ${JSON.stringify(stagesSummary)}`;
            if (error instanceof Error) {
              error.message += ` | ${diagnostic}`;
              throw error;
            }
            throw new Error(diagnostic, { cause: error });
          } finally {
            releaseSlow.resolve();
            await stopQaGatewayFixture(owner);
            for (const res of api.updates.pendingPolls) {
              res.destroy();
            }
          }
        }),
    );
  } finally {
    releaseSlow.resolve();
    await stopQaGatewayFixture(owner);
    for (const res of api.updates.pendingPolls) {
      res.destroy();
    }
  }
}, 180_000);
