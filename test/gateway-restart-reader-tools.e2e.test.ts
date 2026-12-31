import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { asRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { findSubagentSpawnReceipt } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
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

const people = { alice: "alice@reader.example.test", bob: "bob@reader.example.test" };
const origin = "https://reader.example.test";
const scopes = ["operator.read", "operator.write"];
const sessionKey = "agent:main:dashboard:reader-tools";
const deny = ["exec", "process"];

it.skipIf(process.platform === "win32").for([
  { reader: "bob", rule: "bob may not", ran: false },
  { reader: "alice", rule: "only alice may", ran: true },
] as const)(
  "keeps $reader's tools when a stopped turn continues ($rule)",
  { timeout: 180_000 },
  async ({ reader, ran }, { signal }) => {
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const requested = createDeferred();
    const helper = createDeferred<() => void>();
    const probes = [createDeferred<string>(), createDeferred<string>()];
    let restarted = 0;
    let ordinal = 0;
    const provider = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (_request, response, body) => {
            const input = Array.isArray(body.input) ? body.input : [];
            const text = JSON.stringify(input);
            const tools = restartToolNames(body);
            const id = ++ordinal;
            const reply = (value: string) =>
              body.stream === false
                ? writeRestartJsonText(response, value, String(id))
                : writeOpenAiResponsesText(response, {
                    text: value,
                    messageId: `msg_${id}`,
                    responseId: `resp_${id}`,
                  });
            if (!tools.length) {
              reply("Reader tools");
              return;
            }
            if (!text.includes("START_A_HELPER")) {
              helper.resolve(() => reply("HELPER_RESULT"));
              return;
            }
            const call = (name: string, args: object) => {
              const wire = tools.includes(name) ? name : "dispatch_action";
              writeRestartToolCall(
                response,
                "reader",
                wire,
                wire === name ? args : { id: name, args },
                id,
              );
            };
            const lastUser = input.findLastIndex((item) => isRecord(item) && item.role === "user");
            const outputs = input
              .slice(lastUser + 1)
              .filter((item) => isRecord(item) && item.type === "function_call_output");
            if (!text.includes("HELPER_RESULT")) {
              if (outputs.some((item) => isRecord(item) && findSubagentSpawnReceipt(item.output))) {
                reply("HELPER_STARTED");
                requested.resolve();
              } else {
                call("sessions_spawn", { task: "HELPER_TASK", context: "isolated" });
              }
              return;
            }
            if (!outputs.length) {
              call("exec", { command: "printf RAN_%s EXEC" });
              return;
            }
            probes[restarted]!.resolve(JSON.stringify(outputs));
            if (restarted) {
              reply("RESULT_READ");
            }
          },
          { ignoreAborted: true },
        ),
    });
    const base = restartResumeConfig(
      buildMockOpenAiResponsesProvider(`http://127.0.0.1:${provider.claim.port}/v1`),
    );
    const instance = await createOpenClawTestInstance({
      name: "restart-reader-tools",
      signal,
      gracefulShutdownTimeoutMs: 60_000,
      config: {
        ...base,
        gateway: {
          ...base.gateway,
          trustedProxies: ["127.0.0.1", "::1"],
          auth: {
            mode: "trusted-proxy",
            token: undefined,
            trustedProxy: {
              userHeader: "x-forwarded-user",
              requiredHeaders: ["x-forwarded-proto"],
              allowLoopback: true,
              deviceAutoApprove: { enabled: true, scopes },
            },
            identityScopes: { [people.alice]: scopes, [people.bob]: scopes },
          },
          controlUi: { enabled: false, allowedOrigins: [origin] },
        },
      },
      env: restartResumeEnv,
    });
    const within = <T>(value: Promise<T>) =>
      withinTest(Promise.race([value, failed.promise]), signal);
    const connected = async <T>(
      user: string,
      use: (call: Awaited<ReturnType<typeof connectProxiedRestartOperator>>["call"]) => Promise<T>,
    ) => {
      const client = await connectProxiedRestartOperator(instance, {
        user,
        origin,
        scopes,
        signal,
      });
      try {
        return await use(client.call);
      } finally {
        await client.close();
      }
    };
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        const [alice, bob] = await Promise.all(
          [people.alice, people.bob].map((user) =>
            connected(user, async (call) => {
              const self = await call<{ profile: { id: string } }>("users.self", {});
              return self.profile.id;
            }),
          ),
        );
        await instance.stopGateway();
        const config = asRecord(JSON.parse(await readFile(instance.configPath, "utf8")));
        await instance.state.writeConfig({
          ...config,
          tools: {
            ...asRecord(config.tools),
            toolsBySender: ran
              ? { "*": { deny }, [`id:${alice}`]: { allow: ["*"] } }
              : { [`id:${bob}`]: { deny } },
          },
        });
        await instance.startGateway();
        await connected(people.alice, (call) =>
          call("sessions.create", { key: sessionKey, agentId: "main", visibility: "shared" }),
        );
        await connected(people[reader], (call) =>
          call("chat.send", {
            sessionKey,
            message: "START_A_HELPER",
            idempotencyKey: randomUUID(),
            deliver: false,
          }),
        );
        await within(requested.promise);
        (await within(helper.promise))();
        const before = await within(probes[0]!.promise);

        const child = instance.child;
        assert(child?.pid, "Owned Gateway process unavailable");
        const closed = once(child, "close");
        restarted = 1;
        expect(child.kill("SIGTERM")).toBe(true);
        await closed;
        await instance.stopGateway();
        await instance.startGateway();
        const after = await within(probes[1]!.promise);

        expect([before, after].map((output) => output.includes("RAN_EXEC"))).toEqual([ran, ran]);
      },
      () => instance.cleanup(),
      async () => {
        provider.listener.closeAllConnections();
        await provider.releaseListener();
        await provider.claim.release();
      },
    );
  },
);
