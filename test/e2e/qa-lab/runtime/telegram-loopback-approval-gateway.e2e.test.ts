// A real Gateway child from this tree's dist, the fake Telegram Bot API and a scripted Responses
// provider on one loopback server. The Gateway's public origin is loopback, as on a local install.
// The operator's DM asks for a config change through the `openclaw` tool, the delegated change
// waits for operator approval, and the operator taps Allow Once; a second change gets Deny.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { withServer, withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, test } from "vitest";
import { createQaGatewayChild, type QaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import { writeOpenAiResponsesItem } from "../../../helpers/openai-responses-item.test-support.js";
import { writeOpenAiResponsesText } from "../../../helpers/openai-responses-sse.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import {
  bindTelegramProof,
  createTelegramApi,
  readTelegramRequest,
  settleTelegramCleanup,
  telegramGatewayOptions,
  telegramProofChannel,
  telegramRequestHandler,
} from "./telegram-gateway.test-support.js";

const PROOF = "telegram-loopback-system-agent-approval";
const BOT_ID = 424242;
const BOT_TOKEN = `${BOT_ID}:${"A".repeat(35)}`;
const OPERATOR_ID = 1357;
const PUBLIC_ORIGIN = "http://localhost:18789";
const APPLIED = "#2F6FEB";
// Each turn is one operator DM, one delegated change, and one tap on its approval prompt.
const TURNS = [
  {
    marker: "QA-LOOPBACK-TURN-ALLOW",
    accent: APPLIED,
    tap: "tga1:s:o:",
    outcome: "Updated ui.seamColor",
    reply: "QA-LOOPBACK-REPLY-ALLOW",
  },
  {
    marker: "QA-LOOPBACK-TURN-DENY",
    accent: "#D1242F",
    tap: "tga1:s:d:",
    outcome: "Denied. No change.",
    reply: "QA-LOOPBACK-REPLY-DENY",
  },
] as const;
// The Bot API calls that carry the prompt, the tap, the resolution and the reply.
const EVIDENCE_METHODS = new Set(["sendMessage", "answerCallbackQuery", "editMessageText"]);

type Button = Record<string, unknown>;

function inlineButtons(body: Record<string, unknown>): Button[] {
  const markup: unknown =
    typeof body.reply_markup === "string" ? JSON.parse(body.reply_markup) : body.reply_markup;
  const rows: unknown[] =
    isRecord(markup) && Array.isArray(markup.inline_keyboard) ? markup.inline_keyboard : [];
  return rows.flatMap((row) => (Array.isArray(row) ? row.filter(isRecord) : []));
}

const callbackData = (button: Button) =>
  typeof button.callback_data === "string" ? button.callback_data : "";

// Telegram refuses a message whose inline button links to a loopback host, and the whole message
// is dropped (production: "Wrong HTTP URL"). The fake Bot API applies the same rule.
function refuseLoopbackButtonUrl(body: Record<string, unknown>): string | undefined {
  for (const button of inlineButtons(body)) {
    if (typeof button.url !== "string") {
      continue;
    }
    const host = new URL(button.url).hostname;
    if (host === "localhost" || host === "[::1]" || host.startsWith("127.")) {
      return `Bad Request: inline keyboard button URL '${button.url}' is invalid: Wrong HTTP URL`;
    }
  }
  return undefined;
}

test("delivers system-agent approvals to Telegram when the public origin is loopback", async ({
  onTestFailed,
}) => {
  const t0 = Date.now();
  const model: Array<Record<string, unknown>> = [];
  const refused = new Map<Record<string, unknown>, string>();
  const toolOutputs = new Map<string, string>();
  let gatewayLogs = "";
  let redact = (text: string) => text.replaceAll(BOT_TOKEN, "<bot-token>");
  const chat = { id: OPERATOR_ID, type: "private", first_name: "QA" };
  const operator = { id: OPERATOR_ID, is_bot: false, first_name: "QA" };
  const bot = { id: BOT_ID, is_bot: true, first_name: "QA", username: "qa_approval_bot" };
  const api = createTelegramApi({
    token: BOT_TOKEN,
    bot,
    chat,
    messageId: (count) => 9000 + count,
    now: () => Math.floor(Date.now() / 1000),
    refuse: (_method, body) => {
      const refusal = refuseLoopbackButtonUrl(body);
      if (refusal) {
        refused.set(body, refusal);
      }
      return refusal;
    },
  });
  const sent = (method: string) =>
    api.calls.filter((call) => call.method === method && !refused.has(call.body));
  const approvalPrompts = () =>
    sent("sendMessage").filter((call) =>
      inlineButtons(call.body).some((button) => callbackData(button).startsWith("tga1:s:")),
    );
  const evidence = () => ({
    proof: PROOF,
    model,
    telegram: api.calls
      .filter((call) => EVIDENCE_METHODS.has(call.method))
      .map(({ method, body }) => {
        const entry: Record<string, unknown> = { method };
        for (const key of ["chat_id", "message_id", "callback_query_id", "text"]) {
          if (body[key] !== undefined) {
            entry[key] = body[key];
          }
        }
        const buttons = inlineButtons(body);
        if (buttons.length > 0) {
          entry.buttons = buttons;
        }
        if (refused.has(body)) {
          entry.refused = refused.get(body);
        }
        return entry;
      }),
    toolOutputs: Object.fromEntries(toolOutputs),
    gatewayApprovalLog: gatewayLogs
      .split("\n")
      .filter((line) => line.includes("approvals: "))
      .slice(-20)
      .map((line) => line.slice(0, 600)),
  });
  onTestFailed(() => {
    process.stderr.write(`${redact(JSON.stringify({ ...evidence(), passed: false }))}\n`);
  });
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!pathname.startsWith("/v1/")) {
      await api.handle(req, res);
      return;
    }
    const raw = await readTelegramRequest(req);
    if (pathname !== "/v1/responses") {
      res.writeHead(404).end();
      return;
    }
    const body: unknown = JSON.parse(raw);
    const request = isRecord(body) ? body : {};
    const tools = (Array.isArray(request.tools) ? request.tools : []).filter(isRecord);
    const parameters = tools.find((tool) => tool.name === "openclaw")?.parameters;
    const delegating =
      isRecord(parameters) && isRecord(parameters.properties) && "message" in parameters.properties;
    const input = (Array.isArray(request.input) ? request.input : []).filter(isRecord);
    // The DM session keeps earlier turns, so only items after the newest operator message count.
    const start = input.findLastIndex(
      (item) =>
        item.role === "user" && TURNS.some(({ marker }) => JSON.stringify(item).includes(marker)),
    );
    const turn = TURNS.find(({ marker }) => JSON.stringify(input[start] ?? {}).includes(marker));
    const current = input.slice(Math.max(start, 0));
    const call = current.find((item) => item.type === "function_call" && item.name === "openclaw");
    const output = call
      ? current.find(
          (item) => item.type === "function_call_output" && item.call_id === call.call_id,
        )
      : undefined;
    const ms = Date.now() - t0;
    const id = randomUUID();
    if (turn && delegating && !output) {
      const message = `config set ui.seamColor ${turn.accent}`;
      model.push({ ms, turn: turn.marker, openclawCall: { message } });
      writeOpenAiResponsesItem(res, `resp_${id}`, {
        type: "function_call",
        id: `fc_${id}`,
        call_id: `call_${id}`,
        name: "openclaw",
        arguments: JSON.stringify({ message }),
        status: "completed",
      });
      return;
    }
    if (turn && output) {
      toolOutputs.set(
        turn.marker,
        typeof output.output === "string" ? output.output : JSON.stringify(output.output),
      );
    }
    const text = turn && output ? turn.reply : "OK";
    model.push({ ms, turn: turn?.marker ?? "helper", reply: text });
    writeOpenAiResponsesText(res, { text, messageId: `msg_${id}`, responseId: `resp_${id}` });
  };
  await withServer(telegramRequestHandler(handle), async (apiRoot) =>
    withTempDir("oc-tg-loopback-approval-", async (workspace) => {
      const previous = redact;
      redact = (text) =>
        previous(text)
          .replaceAll(apiRoot, "http://127.0.0.1:<port>")
          .replaceAll(workspace, "<workspace>")
          .replaceAll(homedir(), "<home>");
      const owner = createQaGatewayChild();
      let gateway: QaGatewayChild | undefined;
      const readAccent = async () => {
        const config: unknown = JSON.parse(await readFile(gateway!.configPath, "utf8"));
        return isRecord(config) && isRecord(config.ui) ? config.ui.seamColor : undefined;
      };
      try {
        gateway = await owner.start(
          telegramGatewayOptions({
            workspace,
            apiRoot,
            providerBaseUrl: `${apiRoot}/v1`,
            telegram: telegramProofChannel(apiRoot, BOT_TOKEN, {
              dmPolicy: "allowlist",
              allowFrom: [String(OPERATOR_ID)],
              streaming: { mode: "off" },
              execApprovals: { enabled: true, approvers: [String(OPERATOR_ID)], target: "dm" },
            }),
            messages: { inbound: { debounceMs: 0 } },
            runtimeEnvPatch: {
              OPENCLAW_SKIP_CHANNELS: undefined,
              OPENCLAW_SKIP_PROVIDERS: undefined,
              OPENAI_API_KEY: undefined,
              ANTHROPIC_API_KEY: undefined,
            },
            mutateConfig: (cfg) => {
              // A local install: the Control UI is on and its public origin is loopback.
              cfg.gateway = {
                ...cfg.gateway,
                publicOrigin: PUBLIC_ORIGIN,
                controlUi: { ...cfg.gateway?.controlUi, enabled: true },
              };
              // The operator owns the Gateway, so the delegated change can be proposed.
              cfg.commands = { ...cfg.commands, ownerAllowFrom: [`telegram:${OPERATOR_ID}`] };
              const qa = cfg.agents?.entries?.qa;
              if (qa) {
                // Delegated changes need the operator's approval for every change.
                qa.tools = {
                  ...qa.tools,
                  profile: "full",
                  openclaw: { autoApproveChanges: false },
                };
              }
              return bindTelegramProof(cfg);
            },
          }),
        );
        await expect
          .poll(() => api.updates.pendingPolls.size, { timeout: 30_000 })
          .toBeGreaterThan(0);
        for (const [index, turn] of TURNS.entries()) {
          const accentBefore = await readAccent();
          api.updates.enqueue({
            update_id: index * 2 + 1,
            message: {
              message_id: 101 + index,
              date: Math.floor(Date.now() / 1000),
              chat,
              from: operator,
              text: `${turn.marker} set the Control UI accent color to ${turn.accent}`,
            },
          });
          await expect
            .poll(() => approvalPrompts().length > index || refused.size > 0, { timeout: 90_000 })
            .toBe(true);
          if (refused.size > 0) {
            // Record the Gateway's own delivery outcome before the assertion below reports it.
            await expect
              .poll(() => gateway?.logs() ?? "", { timeout: 15_000 })
              .toContain("approvals: failed to send request");
          }
          expect([...refused.values()]).toEqual([]);
          const prompt = approvalPrompts()[index]!;
          const buttons = inlineButtons(prompt.body);
          expect(String(prompt.body.chat_id)).toBe(String(OPERATOR_ID));
          expect(String(prompt.body.text)).toContain("OpenClaw change requires approval");
          expect(String(prompt.body.text)).toContain(`ui.seamColor to ${turn.accent}`);
          expect(buttons.filter((button) => "url" in button)).toEqual([]);
          expect(buttons.map((button) => callbackData(button).slice(0, 9))).toEqual([
            "tga1:s:o:",
            "tga1:s:d:",
          ]);
          expect(await readAccent()).toBe(accentBefore);

          const promptMessageId = 9000 + api.calls.indexOf(prompt) + 1;
          const callbackId = `qa-loopback-tap-${index}`;
          api.updates.enqueue({
            update_id: index * 2 + 2,
            callback_query: {
              id: callbackId,
              from: operator,
              chat_instance: "qa-loopback-approval",
              data: callbackData(
                buttons.find((button) => callbackData(button).startsWith(turn.tap))!,
              ),
              message: {
                message_id: promptMessageId,
                date: Math.floor(Date.now() / 1000),
                chat,
                from: bot,
                text: prompt.body.text,
                reply_markup: { inline_keyboard: [buttons] },
              },
            },
          });
          await expect
            .poll(
              () => sent("sendMessage").some((call) => String(call.body.text).includes(turn.reply)),
              { timeout: 90_000 },
            )
            .toBe(true);
          await expect
            .poll(
              () =>
                sent("editMessageText").some(
                  (call) => Number(call.body.message_id) === promptMessageId,
                ),
              { timeout: 30_000 },
            )
            .toBe(true);
          expect(
            sent("answerCallbackQuery").some((call) => call.body.callback_query_id === callbackId),
          ).toBe(true);
          expect(toolOutputs.get(turn.marker)).toContain(turn.outcome);
          expect(String(await readAccent()).toUpperCase()).toBe(APPLIED);
        }
        expect(refused.size).toBe(0);
        gatewayLogs = gateway.logs();
        process.stderr.write(`${redact(JSON.stringify({ ...evidence(), passed: true }))}\n`);
      } finally {
        gatewayLogs ||= gateway?.logs() ?? "";
        await settleTelegramCleanup(() => stopQaGatewayFixture(owner));
      }
    }),
  );
}, 240_000);
