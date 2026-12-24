import { createServer } from "node:http";
import { inspect } from "node:util";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  restartProviderServer,
  restartResumeEnv,
  writeRestartJsonText,
} from "./gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred, withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";
import { listenLoopback, readBody, replyJson } from "./telegram-http.test-support.js";

const INPUT = "REFUSAL_NOTE_INPUT";
const DONE = "REFUSAL_NOTE_DONE";
const NOTE = "The Gateway restarted and I couldn't continue your last request.";
const REFUSED_LOG = /Skipped restart resume for .*admissionStage/;

it.skipIf(process.platform === "win32").for([
  { name: "refused in a direct chat", owner: false, direct: true },
  { name: "refused in a shared session", owner: false, direct: false },
  { name: "resumed", owner: true, direct: false },
])(
  "sends the right note when a restart ends a request ($name)",
  { timeout: 240_000 },
  async ({ name, owner, direct }, { signal, onTestFailed }) => {
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const entered = createDeferred();
    let restarted = false;
    let ordinal = 0;
    let instance: Awaited<ReturnType<typeof createOpenClawTestInstance>> | undefined;
    const provider = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (_request, response, body) => {
            const id = ++ordinal;
            if (!restarted && JSON.stringify(body.input).includes(INPUT)) {
              entered.resolve();
              return;
            }
            if (body.stream === false) {
              writeRestartJsonText(response, DONE, String(id));
            } else {
              writeOpenAiResponsesText(response, {
                text: DONE,
                messageId: `msg_${id}`,
                responseId: `resp_${id}`,
              });
            }
          },
          { ignoreAborted: true },
        ),
    });
    const updates: { update_id: number; message: object }[] = [];
    const sent: { chat: string; body: string }[] = [];
    const botApi = await listenLoopback(
      createServer((request, response) => {
        readBody(request, (raw) => {
          const url = new URL(request.url ?? "/", "http://127.0.0.1");
          const method = url.pathname.split("/").at(-1);
          const payload = raw.startsWith("{") ? asRecord(JSON.parse(raw)) : {};
          if (method === "getMe") {
            replyJson(response, {
              ok: true,
              result: { id: 9911, is_bot: true, first_name: "Fixture", username: "NoteBot" },
            });
          } else if (method === "getUpdates") {
            const offset = Number(payload.offset ?? url.searchParams.get("offset") ?? 0);
            setTimeout(
              () =>
                replyJson(response, {
                  ok: true,
                  result: updates.filter((update) => update.update_id >= offset),
                }),
              100,
            );
          } else if (method === "sendMessage" || method === "sendRichMessage") {
            sent.push({ chat: String(payload.chat_id), body: raw });
            replyJson(response, {
              ok: true,
              result: {
                message_id: 1000 + sent.length,
                date: 1,
                chat: { id: 123, type: "private" },
                text: "",
              },
            });
          } else {
            replyJson(response, { ok: true, result: true });
          }
        });
      }),
    );
    onTestFailed(() => {
      process.stderr.write((instance?.logs() ?? "").slice(-12_000));
    });
    const facts = () => ({
      refused: REFUSED_LOG.test(instance!.logs()),
      noteChats: sent.filter(({ body }) => body.includes(NOTE)).map(({ chat }) => chat),
      answered: sent.some(({ body }) => body.includes(DONE)),
    });
    const print = (label: string) => {
      const current = facts();
      process.stdout.write(`[refusal-note] ${name} | ${label} ${JSON.stringify(current)}\n`);
      return current;
    };
    const settle = () =>
      new Promise((resolve) => {
        setTimeout(resolve, 10_000);
      });
    await runQaGatewayFixture(
      async () => {
        const gateway = (instance = await createOpenClawTestInstance({
          name: "restart-refusal-note",
          signal,
          gracefulShutdownTimeoutMs: 60_000,
          env: { ...restartResumeEnv, OPENCLAW_SKIP_CHANNELS: undefined },
          config: {
            ...restartResumeConfig(
              buildMockOpenAiResponsesProvider(`http://127.0.0.1:${provider.claim.port}/v1`),
            ),
            session: { dmScope: direct ? "per-channel-peer" : "main" },
            ...(owner ? { commands: { ownerAllowFrom: ["telegram:123"] } } : {}),
            plugins: { slots: { memory: "none" }, entries: { telegram: { enabled: true } } },
            channels: {
              telegram: {
                enabled: true,
                accounts: {
                  default: {
                    botToken: "9911:synthetic-note-fixture",
                    apiRoot: botApi.url,
                    dmPolicy: "allowlist",
                    allowFrom: ["123"],
                    streaming: { mode: "off" },
                  },
                },
              },
            },
          },
        }));
        await gateway.startGateway();
        updates.push({
          update_id: 101,
          message: {
            message_id: 101,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 123, type: "private", first_name: "Fixture" },
            from: { id: 123, is_bot: false, first_name: "Fixture" },
            text: INPUT,
          },
        });
        await withinTest(Promise.race([entered.promise, failed.promise]), signal);
        await gateway.stopGateway();
        restarted = true;
        await gateway.startGateway();
        await vi.waitFor(() => expect(facts()[owner ? "answered" : "refused"]).toBe(true), {
          timeout: 60_000,
          interval: 200,
        });
        await settle();
        const first = print("first restart");
        await gateway.stopGateway();
        await gateway.startGateway();
        await settle();
        const second = print("second restart");

        const expected = { refused: !owner, answered: owner, noteChats: direct ? ["123"] : [] };
        expect(first).toEqual(expected);
        expect(second).toEqual(expected);
      },
      () => instance?.cleanup(),
      () => botApi.close(),
      async () => {
        provider.listener.closeAllConnections();
        await provider.releaseListener();
        await provider.claim.release();
      },
    ).catch((error: unknown) => {
      process.stdout.write(`[refusal-note] ${name} | error ${inspect(error, { depth: 8 })}\n`);
      throw error;
    });
  },
);
