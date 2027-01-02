import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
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
const deny = ["exec", "process"];
const refused =
  /exec is (?:outside the tools this run allows|not available during a child-completion turn)/;

it.skipIf(process.platform === "win32").for([
  { reader: "bob", rule: "bob may not", ran: false },
  { reader: "alice", rule: "only alice may", ran: true },
  { reader: "alice", rule: "a plugin started it without tools", ran: false, plugin: true },
  { reader: "alice", rule: "a plugin started it", ran: true, plugin: true },
  { reader: "alice", rule: "a waiting plugin run", ran: true, plugin: true, waits: true },
  {
    reader: "alice",
    rule: "a waiting plugin run without tools",
    ran: false,
    plugin: true,
    waits: true,
  },
  {
    reader: "alice",
    rule: "a queued plugin helper",
    ran: true,
    plugin: true,
    waits: true,
    helps: true,
  },
  {
    reader: "alice",
    rule: "a queued plugin helper without tools",
    ran: false,
    plugin: true,
    waits: true,
    helps: true,
  },
  {
    reader: "alice",
    rule: "a killed plugin helper",
    ran: true,
    plugin: true,
    killed: true,
    helps: true,
  },
  {
    reader: "alice",
    rule: "a killed plugin helper without tools",
    ran: false,
    plugin: true,
    killed: true,
    helps: true,
  },
] as const)(
  "keeps $reader's tools when a stopped turn continues ($rule)",
  { timeout: 180_000 },
  async ({ reader, ran, ...row }, { signal }) => {
    const plugin = "plugin" in row;
    const waits = "waits" in row;
    const killed = "killed" in row;
    const helps = "helps" in row;
    const sessionKey = `agent:main:${helps ? "subagent" : "dashboard"}:reader-tools`;
    const held = createDeferred();
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const requested = createDeferred();
    const helper = createDeferred<() => void>();
    const beforeStop = { word: "BEFORE", callId: "", output: createDeferred<string>() };
    const afterStart = { word: "AFTER", callId: "", output: createDeferred<string>() };
    let probe = beforeStop;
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
            const lastUser = input.findLastIndex((item) => isRecord(item) && item.role === "user");
            if (waits && !JSON.stringify(input[lastUser] ?? "").includes("START_A_HELPER")) {
              held.resolve();
              if (probe === afterStart) {
                reply("DONE");
              }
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
            const output = input.find(
              (item) =>
                isRecord(item) &&
                item.type === "function_call_output" &&
                item.call_id === probe.callId,
            );
            if (!output) {
              probe.callId = `call_reader_${id}`;
              call("exec", { command: `printf RAN_%s ${probe.word}` });
              return;
            }
            probe.output.resolve(JSON.stringify(output));
            if (probe === afterStart) {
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
    if (plugin) {
      const pluginDir = instance.state.path("reader-probe");
      await mkdir(pluginDir, { recursive: true });
      await Promise.all(
        Object.entries({
          "package.json": JSON.stringify({
            name: "reader-probe",
            version: "1.0.0",
            openclaw: { extensions: ["./index.cjs"] },
          }),
          "openclaw.plugin.json": JSON.stringify({
            id: "reader-probe",
            activation: { onStartup: true },
            configSchema: { type: "object" },
          }),
          "index.cjs": `module.exports = { id: "reader-probe", register(api) {
            api.registerGatewayMethod("reader-probe.run", async ({ params, respond }) => {
              respond(true, await api.runtime.subagent.run({ ...params, deliver: false }));
            }, { scope: "operator.write" });
          } };`,
        }).map(([name, content]) => writeFile(path.join(pluginDir, name), content)),
      );
    }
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
        const agents = asRecord(config.agents);
        await instance.state.writeConfig({
          ...config,
          ...(waits &&
            helps && {
              agents: {
                ...agents,
                defaults: {
                  ...asRecord(agents.defaults),
                  maxConcurrent: 1,
                  subagents: { ...asRecord(asRecord(agents.defaults).subagents), maxConcurrent: 1 },
                },
              },
            }),
          ...(plugin && {
            plugins: {
              enabled: true,
              allow: ["reader-probe"],
              slots: { memory: "none" },
              load: { paths: [instance.state.path("reader-probe")] },
              entries: { "reader-probe": { enabled: true } },
            },
          }),
          tools: {
            ...asRecord(config.tools),
            toolsBySender:
              ran || plugin
                ? { "*": { deny }, [`id:${alice}`]: { allow: ["*"] } }
                : { [`id:${bob}`]: { deny } },
          },
        });
        await instance.startGateway();
        if (!helps) {
          await connected(people.alice, (call) =>
            call("sessions.create", { key: sessionKey, agentId: "main", visibility: "shared" }),
          );
        }
        if (waits) {
          await connected(people.bob, (call) =>
            call(helps ? "reader-probe.run" : "chat.send", {
              sessionKey: helps ? "agent:main:subagent:reader-busy" : sessionKey,
              message: "KEEP_BUSY",
              idempotencyKey: randomUUID(),
              ...(!helps && { deliver: false }),
            }),
          );
          await within(held.promise);
        }
        await connected(people[reader], (call) =>
          plugin
            ? call("reader-probe.run", {
                sessionKey,
                message: "START_A_HELPER HELPER_RESULT",
                idempotencyKey: randomUUID(),
                disableTools: !ran,
              })
            : call("chat.send", {
                sessionKey,
                message: "START_A_HELPER",
                idempotencyKey: randomUUID(),
                deliver: false,
              }),
        );
        if (!plugin) {
          await within(requested.promise);
          (await within(helper.promise))();
        }
        const before = waits ? undefined : await within(beforeStop.output.promise);

        const child = instance.child;
        assert(child?.pid, "Owned Gateway process unavailable");
        const closed = once(child, "close");
        expect(child.kill(killed ? "SIGKILL" : "SIGTERM")).toBe(true);
        await closed;
        await instance.stopGateway();
        expect(beforeStop.callId === "").toBe(waits);
        probe = afterStart;
        await instance.startGateway();
        const after = await within(afterStart.output.promise);

        expect(afterStart.callId).not.toBe(beforeStop.callId);
        if (before !== undefined) {
          expect(before).toMatch(ran ? /RAN_BEFORE/ : refused);
        }
        expect(after).toMatch(ran ? /RAN_AFTER/ : refused);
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
