import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import { loadOrCreateDeviceIdentity } from "../src/infra/device-identity.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../src/utils/message-channel.js";
import { acquireGatewayTestClient } from "./helpers/gateway-client.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const PATHS = ["cron", "session", "gateway.port"];
const ROUNDS = 6;

it("answers repeated config reads in Ask OpenClaw without rebuilding the config schema", async () => {
  let instance: OpenClawTestInstance | undefined;
  let client: GatewayClient | undefined;
  await runQaGatewayFixture(
    async () => {
      instance = await createOpenClawTestInstance({
        name: "system-agent-config-read",
        env: {
          OPENCLAW_SKIP_PROVIDERS: undefined,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_TEST_FAST: "1",
        },
        config: {
          agents: { defaults: { model: "fixture/test-model" } },
          models: {
            providers: {
              fixture: {
                api: "openai-responses",
                baseUrl: "http://127.0.0.1:9/v1",
                apiKey: "synthetic-unused-key",
                models: [
                  {
                    id: "test-model",
                    name: "Fixture",
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 64000,
                    maxTokens: 1000,
                  },
                ],
              },
            },
          },
        },
      });
      await instance.startGateway();
      client = await acquireGatewayTestClient(
        {
          url: instance.url,
          token: instance.gatewayToken,
          clientName: GATEWAY_CLIENT_NAMES.TEST,
          mode: GATEWAY_CLIENT_MODES.TEST,
          role: "operator",
          scopes: ["operator.admin", "operator.read", "operator.write"],
          deviceIdentity: loadOrCreateDeviceIdentity({
            path: instance.state.statePath("test-device", "client", "credentials.sqlite"),
          }),
        },
        {
          timeoutMs: 10_000,
          timeoutMessage: "Config client did not connect",
          closeMessage: "Config client closed before connecting",
        },
      );

      const sessionId = randomUUID();
      const warm: number[] = [];
      for (let round = 0; round < ROUNDS; round += 1) {
        for (const path of PATHS) {
          const started = performance.now();
          const result = await client.request(
            "openclaw.chat",
            { sessionId, message: `config get ${path}` },
            { timeoutMs: 60_000 },
          );
          const elapsed = performance.now() - started;
          if (round > 0) {
            warm.push(elapsed);
          }
          expect(result).toMatchObject({ sessionId, reply: expect.stringContaining(path) });
          if (path === "gateway.port") {
            expect(result).toMatchObject({
              reply: expect.stringContaining(`gateway.port = ${instance?.port}`),
            });
          }
        }
      }
      warm.sort((a, b) => a - b);
      const median = warm[Math.floor(warm.length / 2)] ?? 0;
      const p95 = warm[Math.ceil(warm.length * 0.95) - 1] ?? 0;
      process.stderr.write(
        `[config-read-proof] ${JSON.stringify({ warmReads: warm.length, medianMs: Math.round(median), p95Ms: Math.round(p95) })}\n`,
      );
      // Rebuilding the full plugin and channel schema on every read costs ~180 ms on a
      // fast host; a reused schema answers in single-digit milliseconds.
      expect(median).toBeLessThan(100);
    },
    () => client?.stopAndWait(),
    () => instance?.cleanup(),
  );
}, 240_000);
