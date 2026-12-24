import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectProxiedRestartOperator,
  restartProviderServer,
  restartResumeEnv,
  restartToolNames,
  writeRestartJsonText,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred, withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const SENDER_INPUT = "SETTINGS_SENDER_INPUT";
const TARGET_INPUT = "SETTINGS_TARGET_INPUT";
const senderKey = "agent:main:dashboard:settings-sender";
const targetKey = "agent:main:dashboard:settings-target";
const origin = "https://settings.example.test";
const scopes = ["operator.read", "operator.write"];
const admin = "admin@settings.example.test";

function lastToolOutput(body: Record<string, unknown>): string {
  const items = Array.isArray(body.input) ? body.input.map((item) => asRecord(item)) : [];
  return JSON.stringify(
    items.findLast((item) => item.type === "function_call_output")?.output ?? null,
  );
}

const REFUSED = "write is outside the tools this run allows. Do not retry write.";

const cases = [
  { name: "read-only sender, two restarts", permissionMode: "read-only", restarts: 2 },
  { name: "default sender, one restart", permissionMode: undefined, restarts: 1 },
  {
    name: "read-only chat given full access mid-run, two restarts",
    permissionMode: "read-only",
    widened: true,
    restarts: 2,
  },
] as const;

it.skipIf(process.platform === "win32").for(cases)(
  "keeps turn settings after a restart ($name)",
  { timeout: 180_000 },
  async ({ permissionMode, restarts, ...options }, { signal }) => {
    const widened = "widened" in options;
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const outputs = Array.from({ length: restarts + 1 }, () => createDeferred<string>());
    const finish = createDeferred();
    const effectPath = (run: number) => instance!.state.path(`settings-effect-${run}`);
    let instance: Awaited<ReturnType<typeof createOpenClawTestInstance>> | undefined;
    let client: Awaited<ReturnType<typeof connectProxiedRestartOperator>> | undefined;
    let run = 0;
    let callsInRun = 0;
    let sent = false;
    let ordinal = 0;
    const provider = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (_request, response, body) => {
            const input = JSON.stringify(body.input);
            const tools = restartToolNames(body);
            const id = ++ordinal;
            const text = (value: string) =>
              body.stream === false
                ? writeRestartJsonText(response, value, String(id))
                : writeOpenAiResponsesText(response, {
                    text: value,
                    messageId: `msg_${id}`,
                    responseId: `resp_${id}`,
                  });
            if (!tools.length) {
              text("Settings chat");
              return;
            }
            if (input.includes(SENDER_INPUT)) {
              if (sent) {
                text("SENDER_DONE");
                return;
              }
              sent = true;
              const args = { sessionKey: targetKey, message: TARGET_INPUT, timeoutSeconds: 0 };
              const direct = tools.includes("sessions_send");
              writeRestartToolCall(
                response,
                "settings",
                direct ? "sessions_send" : "dispatch_action",
                direct ? args : { id: "sessions_send", args },
                id,
              );
              return;
            }
            if (!input.includes(TARGET_INPUT)) {
              text("UNRELATED");
              return;
            }
            const call = callsInRun++;
            if (call === 0) {
              writeRestartToolCall(
                response,
                "settings",
                "write",
                { path: effectPath(run), content: "written" },
                id,
              );
              return;
            }
            if (call === 1) {
              outputs[run]!.resolve(lastToolOutput(body));
              if (run === restarts) {
                await finish.promise;
                text("TARGET_DONE");
              }
            }
          },
          { ignoreAborted: true },
        ),
    });
    const base = restartResumeConfig(
      buildMockOpenAiResponsesProvider(`http://127.0.0.1:${provider.claim.port}/v1`),
    );
    await runQaGatewayFixture(
      async () => {
        const gateway = (instance = await createOpenClawTestInstance({
          name: "restart-turn-settings",
          signal,
          gracefulShutdownTimeoutMs: 60_000,
          config: {
            ...base,
            tools: {
              allow: ["read", "write", "sessions_send"],
              codeMode: { enabled: false },
              sessions: { visibility: "all" },
            },
            gateway: {
              mode: "local",
              bind: "loopback",
              trustedProxies: ["127.0.0.1", "::1"],
              roles: {
                default: "operator",
                definitions: {
                  operator: {
                    scopes: ["operator.admin"],
                    agents: "*",
                    sessions: { others: "write" },
                  },
                },
              },
              auth: {
                mode: "trusted-proxy",
                token: undefined,
                trustedProxy: {
                  userHeader: "x-forwarded-user",
                  requiredHeaders: ["x-forwarded-proto"],
                  allowLoopback: true,
                  deviceAutoApprove: { enabled: true, scopes },
                },
                identityScopes: { [admin]: ["operator.admin"] },
              },
              controlUi: { enabled: false, allowedOrigins: [origin] },
            },
          },
          env: restartResumeEnv,
        }));
        const startAndConnect = async () => {
          await gateway.startGateway();
          client = await connectProxiedRestartOperator(gateway, {
            user: "requester@settings.example.test",
            origin,
            scopes,
            signal,
          });
          return client;
        };
        const observeRun = async (index: number) => ({
          output: await withinTest(Promise.race([outputs[index]!.promise, failed.promise]), signal),
          wrote: existsSync(effectPath(index)),
        });

        const first = await startAndConnect();
        await first.call("sessions.create", {
          key: targetKey,
          agentId: "main",
          ...(widened ? { permissionMode } : {}),
        });
        await first.call("sessions.create", {
          key: senderKey,
          agentId: "main",
          ...(permissionMode ? { permissionMode } : {}),
        });
        await first.call("chat.send", {
          sessionKey: widened ? targetKey : senderKey,
          message: widened ? TARGET_INPUT : SENDER_INPUT,
          idempotencyKey: randomUUID(),
        });
        const runs = [await observeRun(0)];
        if (widened) {
          const editor = await connectProxiedRestartOperator(gateway, {
            user: admin,
            origin,
            scopes: ["operator.admin"],
            signal,
          });
          await editor.call("sessions.patch", { key: targetKey, permissionMode: "full" });
          await editor.close();
        }

        while (run < restarts) {
          await client?.close();
          client = undefined;
          await gateway.stopGateway();
          run += 1;
          callsInRun = 0;
          await startAndConnect();
          runs.push(await observeRun(run));
        }
        finish.resolve();

        for (const observed of runs) {
          expect(observed).toEqual({
            // A read-only chat has no write tool. A read-only sender's target lists it and refuses.
            output: widened
              ? expect.any(String)
              : permissionMode
                ? expect.stringContaining(REFUSED)
                : expect.not.stringContaining(REFUSED),
            wrote: !permissionMode,
          });
        }
      },
      () => client?.close(),
      () => instance?.cleanup(),
      async () => {
        finish.resolve();
        provider.listener.closeAllConnections();
        await provider.releaseListener();
        await provider.claim.release();
      },
    );
  },
);
