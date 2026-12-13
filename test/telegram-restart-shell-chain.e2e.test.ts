import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { asRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import {
  restartEnv,
  restartModelConfig,
  restartToolNames,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import {
  closeHttpServer,
  listenLoopback,
  respondJson,
} from "./helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred, withinTest } from "./helpers/promise.js";
import { readBody } from "./telegram-http.test-support.js";

const RESUME = "The Gateway restarted while you were working.";
const REQUEST = "Run the restart chain.";
const FINAL = "RESTART_CHAIN_FINAL_7731";

// The latest input is a restart notice, not a tool result from the same turn.
function resumesAfterRestart(input: unknown): boolean {
  const items = Array.isArray(input) ? input : [];
  const last = items.findLastIndex(
    (item) => isRecord(item) && (item.role === "assistant" || item.type === "function_call_output"),
  );
  return items
    .slice(last + 1)
    .some(
      (item) => isRecord(item) && item.role === "user" && JSON.stringify(item).includes(RESUME),
    );
}

// A Gateway restart interrupts each shell call before it saves a result.
it.skipIf(process.platform === "win32")(
  "delivers the final Telegram reply after shell calls in two chained restarts",
  { timeout: 180_000 },
  async ({ signal }) => {
    let generation = 0;
    let finals = 0;
    const started = [0, 1].map(() => createDeferred());
    const sends: Array<Record<string, unknown>> = [];
    let inboundReady = false;
    let inboundSent = false;
    let origin = "";
    const provider = createServer((request, response) => {
      readBody(request, (raw) => {
        const shell = /^\/shell\/(\d)$/.exec(request.url ?? "");
        if (shell) {
          started[Number(shell[1])]?.resolve();
          response.writeHead(204).end();
          return;
        }
        const body = asRecord(JSON.parse(raw));
        const text = (value: string) =>
          writeOpenAiResponsesText(response, {
            text: value,
            messageId: `msg_${generation}`,
            responseId: `resp_${generation}_${value.length}`,
          });
        const input = JSON.stringify(body.input);
        if (!restartToolNames(body).includes("exec") || !input.includes(REQUEST)) {
          text("Synthetic side request");
          return;
        }
        const resumed = resumesAfterRestart(body.input);
        if (generation === 2 && resumed) {
          finals++;
          text(FINAL);
          return;
        }
        if (generation === Number(resumed) && generation < 2) {
          const script = `fetch(${JSON.stringify(`${origin}/shell/${generation}`)},{method:"POST"}).then(()=>setInterval(()=>{},1000))`;
          writeRestartToolCall(
            response,
            "chain",
            "exec",
            {
              command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
              yieldMs: 120_000,
              timeoutSeconds: 600,
            },
            generation,
          );
          return;
        }
        text(`UNEXPECTED_${generation}_${resumed}`);
      });
    });
    const botApi = createServer((request, response) => {
      readBody(request, (raw) => {
        const payload = asRecord(raw ? JSON.parse(raw) : {});
        const method = request.url?.split("/").at(-1);
        if (method === "getMe") {
          respondJson(response, {
            ok: true,
            result: { id: 7731, is_bot: true, first_name: "Fixture", username: "ChainFixtureBot" },
          });
        } else if (method === "getUpdates") {
          const result =
            inboundReady && !inboundSent
              ? [
                  {
                    update_id: 7731,
                    message: {
                      message_id: 10,
                      date: Math.floor(Date.now() / 1000),
                      chat: { id: 123, type: "private", first_name: "Fixture" },
                      from: { id: 123, is_bot: false, first_name: "Fixture" },
                      text: REQUEST,
                    },
                  },
                ]
              : [];
          inboundSent ||= result.length > 0;
          setTimeout(() => respondJson(response, { ok: true, result }), 100);
        } else if (method === "sendMessage" || method === "sendRichMessage") {
          sends.push(payload);
          respondJson(response, {
            ok: true,
            result: {
              message_id: 100 + sends.length,
              date: 1,
              chat: { id: 123, type: "private" },
              text: payload.text,
            },
          });
        } else {
          respondJson(response, { ok: true, result: true });
        }
      });
    });
    origin = await listenLoopback(provider);
    const apiRoot = await listenLoopback(botApi);
    const model = buildMockOpenAiResponsesProvider(`${origin}/v1`);
    const base = restartModelConfig(model, undefined);
    const instance = await createOpenClawTestInstance({
      name: "telegram-restart-shell-chain",
      signal,
      startTimeoutMs: 90_000,
      gracefulShutdownTimeoutMs: 60_000,
      env: { ...restartEnv, OPENCLAW_NO_RESPAWN: "1", OPENCLAW_SKIP_CHANNELS: undefined },
      config: {
        ...base,
        commands: { ownerAllowFrom: ["telegram:123"] },
        update: { checkOnStart: false },
        browser: { enabled: false },
        discovery: { mdns: { mode: "off" } },
        tools: {
          allow: ["exec", "process"],
          codeMode: { enabled: false },
          exec: { host: "gateway", security: "full", ask: "off" },
        },
        channels: {
          telegram: {
            enabled: true,
            accounts: {
              default: {
                botToken: "7731:synthetic-restart-chain-fixture",
                apiRoot,
                dmPolicy: "allowlist",
                allowFrom: ["123"],
                streaming: { mode: "off" },
              },
            },
          },
        },
        plugins: { slots: { memory: "none" }, entries: { telegram: { enabled: true } } },
      },
    });
    const restart = async () => {
      const child = instance.child;
      assert(child?.pid, "Owned Gateway process unavailable");
      const closed = once(child, "close");
      generation++;
      expect(child.kill("SIGTERM")).toBe(true);
      expect(await withinTest(closed, signal), instance.logs()).toEqual([0, null]);
      await instance.stopGateway();
      await instance.startGateway();
    };
    try {
      await instance.startGateway();
      inboundReady = true;
      await withinTest(started[0]!.promise, signal);
      await restart();
      // The second shell call runs inside the first restart's continuation.
      await withinTest(started[1]!.promise, signal);
      await restart();
      // The model answers the second continuation; the requester must receive that answer.
      await vi.waitFor(() => expect(finals).toBe(1), { timeout: 60_000 });
      await vi.waitFor(() => expect(sends.filter((send) => send.text === FINAL)).toHaveLength(1), {
        timeout: 30_000,
      });
      expect(String(sends.find((send) => send.text === FINAL)?.chat_id)).toBe("123");
      expect(finals).toBe(1);
    } catch (error) {
      throw new Error(String(error) + "\n" + instance.logs(), { cause: error });
    } finally {
      await instance.cleanup();
      await closeHttpServer(botApi);
      await closeHttpServer(provider);
    }
  },
);
