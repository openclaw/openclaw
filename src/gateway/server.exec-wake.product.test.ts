import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as quiet } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { isCompletionCheckRequest } from "../../test/helpers/openai-responses-sse.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

type Reply = "answer" | "fail" | "hold";

/** A real Gateway, real background commands and a provider that can be failed or held. */
async function withBackgroundCommands(
  name: string,
  commandCount: number,
  run: (chat: {
    /** Lets a command finish. Its output names it, so each result can be counted. */
    finish: (...commands: number[]) => void;
    provider: (reply: Reply) => void;
    /** Model requests of this chat that carry at least one finished result. */
    wakes: () => string[];
    /** How often each result appears in one model request. */
    seen: (body: string | undefined) => number[];
    ask: (message: string) => Promise<string>;
    stop: () => Promise<unknown>;
    restart: () => Promise<void>;
    waiting: () => Promise<number>;
  }) => Promise<void>,
) {
  await withOpenClawTestState(kernelGatewayTestStateOptions(name), async (state) => {
    const nonce = randomUUID().slice(0, 8);
    const prompt = `Start the background commands ${nonce}.`;
    const marker = (command: number) => `C${command}_DONE_${nonce}`;
    const release = (command: number) => path.join(state.workspaceDir, `${nonce}-${command}`);
    const commands = Array.from({ length: commandCount }, (_, index) => index + 1);
    const requests: string[] = [];
    let reply: Reply = "answer";
    let started = false;
    const fixture = createChatFixture(name, {
      configure: (config) => ({
        ...config,
        agents: { defaults: { ...config.agents?.defaults, utilityModel: "" } },
        plugins: { slots: { memory: "none" } },
        tools: { profile: "coding", toolSearch: false, exec: { host: "gateway", mode: "full" } },
      }),
      respond: async (body, _sessionId, response) => {
        if (body.includes("conversationLabelSource")) {
          return "Command test";
        }
        if (isCompletionCheckRequest(body)) {
          return "NO_REPLY";
        }
        requests.push(body);
        if (reply === "fail") {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "provider is down" } }));
          return undefined;
        }
        if (reply === "hold") {
          return undefined;
        }
        const next = (body.match(/"function_call_output"/g) ?? []).length + 1;
        if (!started && next <= commandCount) {
          writeToolCall(response, "exec", {
            command: `until [ -e ${JSON.stringify(release(next))} ]; do sleep 0.05; done; echo C${next}_'DONE'_${nonce}`,
            background: true,
            timeoutSeconds: 280,
          });
          return undefined;
        }
        started = true;
        return "Noted.";
      },
    });
    const seen = (body: string | undefined) =>
      commands.map((command) => (body?.split(marker(command)).length ?? 1) - 1);
    await runQaGatewayFixture(
      async () => {
        await fixture.start();
        const { key: sessionKey, sessionId } = await fixture.client.request<{
          key: string;
          sessionId: string;
        }>("sessions.create", { agentId: "main", label: name });
        const ask = async (message: string) => {
          const { runId } = await fixture.client.request<{ runId: string }>("chat.send", {
            sessionKey,
            message,
            idempotencyKey: randomUUID(),
          });
          await vi.waitFor(
            async () =>
              expect(
                await fixture.client.request("agent.wait", { runId, timeoutMs: 1_000 }),
              ).toMatchObject({ status: "ok" }),
            { timeout: 60_000 },
          );
          return requests.findLast((body) => body.includes(message)) ?? "";
        };
        await ask(prompt);
        expect(started).toBe(true);
        await run({
          finish: (...done) => done.forEach((command) => writeFileSync(release(command), "")),
          provider: (next) => {
            reply = next;
          },
          wakes: () => requests.filter((body) => seen(body).some((count) => count > 0)),
          seen,
          ask,
          stop: () => fixture.client.request("chat.abort", { sessionKey }),
          restart: () => fixture.restart(),
          waiting: async () =>
            (
              await listSessionPendingInputs({ agentId: "main", sessionKey, sessionId })
            ).items.filter((row) => row.state === "queued").length,
        });
      },
      () => {
        commands.forEach((command) => writeFileSync(release(command), ""));
        return fixture.close();
      },
    );
  });
}

const eventually = <T>(check: () => T | Promise<T>, timeout = 90_000) =>
  vi.waitFor(check, { timeout, interval: 50 });

it.skipIf(process.platform === "win32")(
  "keeps a command result through a provider outage and shows it once",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-outage", 1, async (chat) => {
      chat.provider("fail");
      chat.finish(1);
      await eventually(() => expect(chat.wakes().length).toBeGreaterThan(0));
      await quiet(5_000);
      const failed = chat.wakes().length;
      chat.provider("answer");
      await eventually(() => expect(chat.wakes().length).toBeGreaterThan(failed));
      expect(chat.seen(await chat.ask("Did the command finish?"))).toEqual([1]);
      expect(await chat.waiting()).toBe(0);
    }),
);

it.skipIf(process.platform === "win32")(
  "wakes the chat once, by itself, after a restart that came before the wake",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-restart", 2, async (chat) => {
      chat.finish(1, 2);
      await eventually(async () => expect(await chat.waiting()).toBe(2), 20_000);
      expect(chat.wakes()).toHaveLength(0);
      await chat.restart();
      await eventually(() => expect(chat.seen(chat.wakes().at(-1))).toEqual([1, 1]));
      await quiet(3_000);
      expect(chat.wakes()).toHaveLength(1);
      expect(chat.seen(await chat.ask("Did the commands finish?"))).toEqual([1, 1]);
      expect(await chat.waiting()).toBe(0);
    }),
);

it.skipIf(process.platform === "win32")(
  "reports many results that finish together once each, in few turns",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-many", 12, async (chat) => {
      chat.finish(...Array.from({ length: 12 }, (_, index) => index + 1));
      const all = Array(12).fill(1);
      await eventually(() => expect(chat.seen(chat.wakes().at(-1))).toEqual(all));
      await quiet(3_000);
      expect(chat.wakes().length).toBeLessThanOrEqual(4);
      expect(chat.seen(await chat.ask("Did the commands finish?"))).toEqual(all);
      expect(await chat.waiting()).toBe(0);
    }),
);

it.skipIf(process.platform === "win32")(
  "ends every result of a stopped request and does not repeat the one already read",
  { timeout: 300_000 },
  () =>
    withBackgroundCommands("exec-wake-stop", 2, async (chat) => {
      chat.provider("hold");
      chat.finish(1);
      await eventually(() => expect(chat.wakes()).toHaveLength(1));
      chat.finish(2);
      await eventually(async () => expect(await chat.waiting()).toBeGreaterThan(0), 20_000);
      chat.provider("answer");
      await chat.stop();
      await quiet(3_000);
      expect(chat.wakes()).toHaveLength(1);
      expect(await chat.waiting()).toBe(0);
      // One request started both commands, so Stop covers the result that was still waiting too.
      expect(chat.seen(await chat.ask("Did the commands finish?"))).toEqual([1, 0]);
    }),
);
