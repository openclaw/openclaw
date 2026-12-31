import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { asRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { findSubagentSpawnReceipt } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectProxiedRestartOperator,
  readRestartSession,
  restartProviderServer,
  restartResumeEnv,
  restartToolNames,
  writeRestartJsonText,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

type Role = "PAUSED" | "READER";
type Turn = { restarted: boolean; about: string; exec: boolean; answered: boolean };

const people = { alice: "alice@restart.example.test", bob: "bob@restart.example.test" };

it.skipIf(process.platform === "win32").for([
  { paused: "alice", reader: "bob", kill: "SIGTERM" },
  { paused: "bob", reader: "alice", kill: "SIGKILL" },
] as const)(
  "$kill while $reader's result is read keeps $paused's pause and both people's tools",
  { timeout: 240_000 },
  async ({ paused, reader, kill }, { signal, onTestFailed }) => {
    const sessionKey = "agent:main:dashboard:two-people";
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    let restarted = false;
    let sequence = 0;
    const turns: Turn[] = [];
    const helpers = new Map<Role, () => void>();
    const reservation = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (_request, response, body) => {
            const input = Array.isArray(body.input) ? body.input : [];
            const text = JSON.stringify(input);
            const tools = restartToolNames(body);
            const ordinal = ++sequence;
            const reply = (value: string) =>
              body.stream === false
                ? writeRestartJsonText(response, value, String(ordinal))
                : writeOpenAiResponsesText(response, {
                    text: value,
                    messageId: `msg_people_${ordinal}`,
                    responseId: `resp_people_${ordinal}`,
                  });
            if (!tools.length) {
              reply("Two people");
              return;
            }
            if (!text.includes("_ASKS_FOR_WORK")) {
              const role = text.includes("PAUSED_HELPER_TASK") ? "PAUSED" : "READER";
              helpers.set(role, () => reply(`${role}_HELPER_RESULT`));
              return;
            }
            const isUser = (item: unknown) => isRecord(item) && item.role === "user";
            const end = input.findLastIndex(isUser);
            const start = input.slice(0, end).findLastIndex((item) => !isUser(item)) + 1;
            const current = JSON.stringify(input.slice(start, end + 1));
            const outputs = input
              .slice(end + 1)
              .filter((item) => isRecord(item) && item.type === "function_call_output");
            const role = (["PAUSED", "READER"] as const).find((candidate) =>
              current.includes(`${candidate}_ASKS_FOR_WORK`),
            );
            const about =
              role && !current.includes("Gateway restarted")
                ? `${role} asks`
                : [
                    current.includes("Gateway restarted") ? "restart" : "",
                    current.includes("PAUSED_HELPER_RESULT") ? "PAUSED result" : "",
                    current.includes("READER_HELPER_RESULT") ? "READER result" : "",
                  ]
                    .filter(Boolean)
                    .join(" + ") || current.slice(0, 400);
            if (!outputs.length) {
              turns.push({ restarted, about, exec: false, answered: false });
            }
            const turn = turns.at(-1)!;
            turn.exec ||= JSON.stringify(outputs).includes("RAN_EXEC");
            const call = (name: string, args: object) => {
              const wire = tools.includes(name) ? name : "dispatch_action";
              writeRestartToolCall(
                response,
                "people",
                wire,
                wire === name ? args : { id: name, args },
                ordinal,
              );
            };
            const asks = role && about === `${role} asks`;
            if (!outputs.length && (asks || restarted)) {
              call("exec", { command: "printf RAN_%s EXEC" });
              return;
            }
            if (asks) {
              if (
                !outputs.some((item) => isRecord(item) && findSubagentSpawnReceipt(item.output))
              ) {
                call("sessions_spawn", { task: `${role}_HELPER_TASK`, context: "isolated" });
              } else if (role === "PAUSED") {
                call("sessions_yield", {});
              } else {
                reply("READER_WORK_STARTED");
              }
              return;
            }
            if (!restarted) {
              return;
            }
            turn.answered = true;
            reply(`ANSWER_${ordinal}`);
          },
          { ignoreAborted: true },
        ),
    });
    const base = restartResumeConfig(
      buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`),
    );
    const origin = "https://control.restart.example.test";
    const scopes = ["operator.read", "operator.write"] as const;
    const instance = await createOpenClawTestInstance({
      name: "two-people",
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
              deviceAutoApprove: { enabled: true, scopes: [...scopes] },
            },
            identityScopes: { [people.alice]: [...scopes], [people.bob]: [...scopes] },
          },
          controlUi: { enabled: false, allowedOrigins: [origin] },
        },
      },
      env: restartResumeEnv,
    });
    const connect = (user: string) =>
      connectProxiedRestartOperator(instance, { user, origin, scopes: [...scopes], signal });
    const clients = new Map<keyof typeof people, Awaited<ReturnType<typeof connect>>>();
    const connectBoth = async () => {
      for (const name of ["alice", "bob"] as const) {
        clients.set(name, await connect(people[name]));
      }
    };
    const closeBoth = async () => {
      for (const client of clients.values()) {
        await client.close();
      }
      clients.clear();
    };
    const send = (name: keyof typeof people, message: string) =>
      clients.get(name)!.call("chat.send", {
        sessionKey,
        message,
        idempotencyKey: randomUUID(),
        deliver: false,
      });
    onTestFailed(() => {
      process.stderr.write(`two people ${JSON.stringify(turns)}\n${instance.logs()}\n`);
    });
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        await connectBoth();
        const bob = await clients.get("bob")!.call<{ profile: { id: string } }>("users.self", {});
        await closeBoth();
        await instance.stopGateway();
        const config = asRecord(JSON.parse(await readFile(instance.configPath, "utf8")));
        await instance.state.writeConfig({
          ...config,
          tools: {
            ...asRecord(config.tools),
            toolsBySender: { [`id:${bob.profile.id}`]: { deny: ["exec", "process"] } },
          },
        });
        await instance.startGateway();
        await connectBoth();
        await clients.get("alice")!.call("sessions.create", {
          key: sessionKey,
          agentId: "main",
          visibility: "shared",
        });
        await send(reader, "READER_ASKS_FOR_WORK");
        await vi.waitFor(() => expect(helpers.has("READER")).toBe(true), { timeout: 30_000 });
        await vi.waitFor(
          async () => {
            const history = await clients
              .get("alice")!
              .call<{ sessionInfo: { hasActiveRun: boolean } }>("chat.history", { sessionKey });
            expect(JSON.stringify(history)).toContain("READER_WORK_STARTED");
            expect(history.sessionInfo.hasActiveRun).toBe(false);
          },
          { timeout: 30_000 },
        );
        await send(paused, "PAUSED_ASKS_FOR_WORK");
        await vi.waitFor(() => expect(helpers.has("PAUSED")).toBe(true), { timeout: 30_000 });
        await vi.waitFor(
          () => {
            const entry = readRestartSession(instance.state.agentDir(), sessionKey);
            expect(entry?.lifecycleRunId).toEqual(expect.any(String));
            expect(entry?.endedAt).toEqual(expect.any(Number));
            expect(entry?.status).toBeUndefined();
          },
          { timeout: 30_000 },
        );
        helpers.get("READER")!();
        await vi.waitFor(
          () => expect(turns.some((turn) => turn.about === "READER result")).toBe(true),
          { timeout: 30_000 },
        );
        helpers.clear();
        const child = instance.child;
        assert(child?.pid, "Owned Gateway process unavailable");
        const closed = once(child, "close");
        expect(child.kill(kill)).toBe(true);
        await closed;
        await closeBoth();
        await instance.stopGateway();
        restarted = true;
        await instance.startGateway();
        await connectBoth();
        await vi.waitFor(() => expect(helpers.has("PAUSED")).toBe(true), { timeout: 60_000 });
        await vi.waitFor(
          () => expect(turns.some((turn) => turn.restarted && turn.answered)).toBe(true),
          { timeout: 30_000 },
        );
        helpers.get("PAUSED")!();
        await vi.waitFor(
          async () => {
            expect(turns.at(-1)).toMatchObject({ about: "PAUSED result", answered: true });
            const history = await clients
              .get("alice")!
              .call<{ sessionInfo: { hasActiveRun: boolean } }>("chat.history", { sessionKey });
            expect(history.sessionInfo.hasActiveRun).toBe(false);
          },
          { timeout: 45_000 },
        );
        await setTimeout(3_000, undefined, { signal });
        const mayExec = { alice: true, bob: false };
        expect(turns.filter((turn) => turn.restarted)).toEqual([
          {
            restarted: true,
            about: "restart + READER result",
            exec: mayExec[reader],
            answered: true,
          },
          { restarted: true, about: "PAUSED result", exec: mayExec[paused], answered: true },
        ]);
      },
      closeBoth,
      instance.cleanup,
      async () => reservation.listener.closeAllConnections(),
      reservation.releaseListener,
      reservation.claim.release,
    );
  },
);
