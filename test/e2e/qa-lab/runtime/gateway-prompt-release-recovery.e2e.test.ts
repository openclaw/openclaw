import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { z } from "zod";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
  respondJson,
} from "../../../helpers/gateway-integration-fixtures.js";
import { runQaGatewayFixture, stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import {
  isolatedGatewayEnv,
  messageText,
  sendChat,
  waitForRun,
  writeFixtureReply,
} from "./gateway-recovery.test-support.js";

const primary = "prompt-release-primary";
const alternate = "prompt-release-alternate";
const requestSchema = z.object({ model: z.string(), input: z.array(z.unknown()) });
const historySchema = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
});

it.each([
  { recovery: "retry", status: 500, code: "server_error", winner: primary },
  { recovery: "fallback", status: 404, code: "model_not_found", winner: alternate },
])(
  "keeps history after a provider error followed by $recovery",
  { timeout: 180_000 },
  async ({ status, code, winner }) => {
    const seed = "Synthetic history receipt";
    const answer = "Synthetic recovery receipt";
    const prompt = "Continue from the synthetic history";
    const requests: Array<{ model: string; input: string }> = [];
    const errors: unknown[] = [];
    const server = createServer((req, res) => {
      void (async () => {
        if (req.method !== "POST" || req.url !== "/v1/responses") {
          respondJson(res, {}, 404);
          return;
        }
        const { model, input } = requestSchema.parse(JSON.parse(await readRequestText(req)));
        requests.push({ model, input: JSON.stringify(input) });
        const index = requests.length;
        if (index === 2) {
          respondJson(res, { error: { code, type: code, message: code } }, status);
          return;
        }
        writeFixtureReply(res, index === 1 ? seed : answer, `msg_${index}`, `resp_${index}`);
      })().catch((error: unknown) => {
        errors.push(error);
        respondJson(res, {}, 500);
      });
    });
    const baseUrl = await listenLoopback(server);
    const owner = createQaGatewayChild();
    await runQaGatewayFixture(
      async () => {
        const gateway = await owner.start({
          repoRoot: process.cwd(),
          useRepoCli: false,
          forcedRuntime: "openclaw",
          providerMode: "mock-openai",
          providerBaseUrl: `${baseUrl}/v1`,
          primaryModel: `mock-openai/${primary}`,
          alternateModel: `mock-openai/${alternate}`,
          transportBaseUrl: baseUrl,
          controlUiEnabled: false,
          runtimeEnvPatch: isolatedGatewayEnv,
          mutateConfig: (config) => ({ ...config, plugins: { slots: { memory: "none" } } }),
        });
        const sessionKey = `agent:qa:prompt-release-${randomUUID()}`;
        for (const message of ["Seed the synthetic history", prompt]) {
          const started = await sendChat(gateway, sessionKey, message);
          expect(await waitForRun(gateway, started.runId)).toMatchObject({ status: "ok" });
        }
        expect(errors).toEqual([]);
        expect(requests.map(({ model }) => model)).toEqual([primary, primary, winner]);
        for (const { input } of requests.slice(1)) {
          expect(input).toContain(seed);
          expect(input).toContain(prompt);
        }
        const { messages } = historySchema.parse(
          await gateway.call("chat.history", { sessionKey }),
        );
        expect(
          messages.filter(
            (message) => message.role === "assistant" && messageText(message) === answer,
          ),
        ).toHaveLength(1);
      },
      () => stopQaGatewayFixture(owner),
      () => closeHttpServer(server),
    );
  },
);
