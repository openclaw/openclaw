import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import * as sessionEvents from "../auto-reply/reply/session-event-target.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadSessionEntry, loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { isIndexedSessionEntry } from "../config/sessions/session-entry-codec.js";
import {
  loadCronJobsStore,
  resolveCronJobsStorePathFromConfigAsync,
  saveCronJobsStore,
} from "../cron/store.js";
import { createDeferredCore } from "../shared/deferred.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

const AUTOMATION = "AUTOMATION_STARTS_A_CHAT";
const WORK = "CHAT_WORKS_IN_THE_BACKGROUND";
const NOTE = "ANOTHER_CHAT_SENDS_A_NOTE";

type ModelRequest = {
  tools?: Array<{ name?: string }>;
  input?: Array<{ type?: string; role?: string; output?: unknown }>;
};

function userText(request: ModelRequest) {
  return JSON.stringify(request.input?.filter((item) => item.role === "user") ?? []);
}

function lastOutput(request: ModelRequest) {
  const output = request.input?.findLast((item) => item.type === "function_call_output")?.output;
  return typeof output === "string" ? output : output ? JSON.stringify(output) : "";
}

async function withAutomationChat(
  options: {
    creatorEnds: "before" | "after";
    toolsAllow?: string[];
    startedBy?: "person";
    runsInChat?: boolean;
    scopeLimit?: string[];
  },
  run: (chat: {
    fixture: ReturnType<typeof createChatFixture>;
    key: string;
    turns: Array<{ tools: string[]; output: string; body: string }>;
    finish: (command: number) => Promise<void>;
    reached: (turns: number) => Promise<void>;
    sendNote: () => Promise<string>;
    runAgain: () => Promise<void>;
  }) => Promise<void>,
) {
  await withOpenClawTestState(
    kernelGatewayTestStateOptions("automation-chat-continues"),
    async (state) => {
      const release = (command: number) => path.join(state.stateDir, `release-${command}`);
      const turns: Array<{ tools: string[]; output: string; body: string }> = [];
      const created = createDeferredCore<string>();
      const creatorMayEnd = createDeferredCore();
      const automationFinished = createDeferredCore<Record<string, unknown>>();
      const finishedRuns: Array<Record<string, unknown>> = [];
      let commands = 0;
      let running = false;
      let noteOutput = "";
      let lastTool = "";
      let chatKey = "";
      const fixture = createChatFixture("automation-chat-continues", {
        configure: (config) => ({
          ...config,
          ...(options.scopeLimit
            ? {
                gateway: {
                  ...config.gateway,
                  roles: {
                    default: "administrator",
                    definitions: {
                      administrator: {
                        scopes: ["operator.admin"],
                        agents: "*",
                        sessions: { others: "write" },
                      },
                    },
                  },
                },
              }
            : {}),
          agents: { ...config.agents, ownership: "explicit", entries: { main: {} } },
          plugins: { slots: { memory: "none" } },
          tools: {
            profile: "coding",
            codeMode: false,
            toolSearch: false,
            exec: { host: "gateway", security: "full", ask: "off" },
            sessions: { visibility: "all" },
          },
          cron: { enabled: false, triggers: { enabled: false } },
        }),
        onEvent: ({ event, payload }) => {
          const value = asOptionalRecord(payload);
          if (event === "cron" && value?.action === "finished") {
            finishedRuns.push(value);
            automationFinished.resolve(value);
          }
        },
        respond: async (body, _sessionId, response) => {
          if (body.includes("conversationLabelSource")) {
            return "Automation chat";
          }
          const request = JSON.parse(body) as ModelRequest;
          const output = lastOutput(request);
          const asked = userText(request);
          lastTool = output;
          if (asked.includes(NOTE)) {
            if (asked.includes(WORK)) {
              return "Note received.";
            }
            if (output) {
              noteOutput = output;
              return "Note sent.";
            }
            writeToolCall(response, "sessions_send", {
              sessionKey: chatKey,
              message: NOTE,
              timeoutSeconds: 0,
            });
            return undefined;
          }
          if (asked.includes(AUTOMATION)) {
            const key = /agent:main:dashboard:[a-f0-9-]{36}/.exec(output)?.[0];
            if (!key) {
              writeToolCall(response, "sessions_create", { agentId: "main", message: WORK });
              return undefined;
            }
            created.resolve(key);
            await creatorMayEnd.promise;
            return "Started the chat.";
          }
          assert(asked.includes(WORK));
          if (running) {
            running = false;
            return "Waiting for the command.";
          }
          turns.push({
            tools: (request.tools ?? []).flatMap(({ name }) => name ?? []).toSorted(),
            output,
            body,
          });
          commands++;
          running = true;
          writeToolCall(response, "exec", {
            command: `while [ ! -f '${release(commands)}' ]; do sleep 0.05; done; echo COMMAND_${commands}_$((40 + 2))`,
            background: true,
          });
          return undefined;
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          const person = ensureProfileForEmail("automation-owner@example.test");
          const home = options.runsInChat
            ? await fixture.client.request<{ key: string }>("sessions.create", { agentId: "main" })
            : undefined;
          const { id } = await fixture.client.request<{ id: string }>("cron.add", {
            name: "Start a chat",
            enabled: true,
            schedule: { kind: "every", everyMs: 86_400_000 },
            sessionTarget: home ? `session:${home.key}` : "isolated",
            wakeMode: "next-heartbeat",
            payload: {
              kind: "agentTurn",
              message: AUTOMATION,
              ...(options.toolsAllow ? { toolsAllow: options.toolsAllow } : {}),
            },
            delivery: { mode: "none" },
          });
          const storePath = await resolveCronJobsStorePathFromConfigAsync(getRuntimeConfig());
          const store = await loadCronJobsStore(storePath);
          const job = store.jobs.find((entry) => entry.id === id);
          assert(job);
          job.ownerProfileId = person.id;
          if (options.scopeLimit) {
            job.scopeLimit = options.scopeLimit;
          }
          await saveCronJobsStore(storePath, store);
          await fixture.restart();
          const startChat = async () => {
            if (options.startedBy === "person") {
              const { key } = await fixture.client.request<{ key: string }>("sessions.create", {
                agentId: "main",
              });
              await sendChatAndWait(fixture.client, key, WORK);
              return key;
            }
            await fixture.client.request("cron.run", { id, mode: "force" });
            return await Promise.race([
              created.promise,
              automationFinished.promise.then((outcome) =>
                expect.fail(`automation ended early: ${lastTool} ${JSON.stringify(outcome)}`),
              ),
            ]);
          };
          const key = await startChat();
          chatKey = key;
          const endCreator = async () => {
            creatorMayEnd.resolve();
            if (options.startedBy === "person") {
              return;
            }
            expect(await automationFinished.promise).toMatchObject({ status: "ok" });
          };
          if (options.creatorEnds === "before") {
            await endCreator();
          }
          const reached = async (count: number) => {
            await vi.waitFor(
              () => {
                const entry = loadSessionEntry({ agentId: "main", sessionKey: key });
                expect(turns.length).toBeGreaterThanOrEqual(count);
                expect(running).toBe(false);
                expect(entry?.status, entry?.lastRunError).toBe("done");
              },
              { timeout: count === 1 ? 60_000 : 30_000, interval: 50 },
            );
          };
          await reached(1);
          if (options.startedBy !== "person") {
            expect(loadSessionEntry({ agentId: "main", sessionKey: key })).toMatchObject({
              createdIndependently: true,
              owner: { actor: { type: "human", id: person.id } },
            });
          }
          await run({
            fixture,
            key,
            turns,
            finish: (command) => fs.writeFile(release(command), ""),
            reached,
            runAgain: async () => {
              await fixture.client.request("cron.run", { id, mode: "force" });
              await vi.waitFor(() => expect(finishedRuns).toHaveLength(2), { timeout: 20_000 });
              expect(finishedRuns[1]).toMatchObject({ jobId: id, status: "ok" });
            },
            sendNote: async () => {
              const { key: sender } = await fixture.client.request<{ key: string }>(
                "sessions.create",
                { agentId: "main" },
              );
              await sendChatAndWait(fixture.client, sender, NOTE);
              return noteOutput;
            },
          });
          if (options.creatorEnds === "after") {
            await endCreator();
          }
          expect(fixture.errors).toEqual([]);
        },
        async () => {
          creatorMayEnd.resolve();
          for (let command = 1; command <= commands; command++) {
            await fs.writeFile(release(command), "");
          }
          await fixture.close();
        },
      );
    },
  );
}

it.for([
  { runsIn: "its own session", creatorEnds: "before" },
  { runsIn: "its own session", creatorEnds: "after" },
  { runsIn: "another chat", creatorEnds: "before" },
  { runsIn: "another chat", creatorEnds: "after" },
] as const)(
  "a chat started by an automation in $runsIn continues when its background command finishes (automation ends $creatorEnds it)",
  { timeout: 120_000 },
  async ({ runsIn, creatorEnds }, { signal }) => {
    await withinTest(
      withAutomationChat(
        { creatorEnds, runsInChat: runsIn === "another chat" },
        async ({ turns, finish, reached }) => {
          for (const command of [1, 2, 3]) {
            await finish(command);
            await reached(command + 1);
            expect(turns[command]?.body).toContain(`COMMAND_${command}_42`);
            expect(turns[command]?.tools).toEqual(turns[0]?.tools);
          }
        },
      ),
      signal,
    );
  },
);

it.for([{ runsIn: "its own session" }, { runsIn: "another chat" }] as const)(
  "a chat started by an administrator's automation in $runsIn continues within the scopes saved with it",
  { timeout: 120_000 },
  async ({ runsIn }, { signal }) => {
    const scopeLimit = ["operator.write"];
    using wakes = vi.spyOn(sessionEvents, "captureSessionEventTargetForHost");
    await withinTest(
      withAutomationChat(
        { creatorEnds: "before", runsInChat: runsIn === "another chat", scopeLimit },
        async ({ key, turns, finish, reached }) => {
          expect(loadSessionEntry({ agentId: "main", sessionKey: key })).toMatchObject({
            $creatorSession: { startedByAutomation: true, scopeLimit },
          });
          for (const command of [1, 2]) {
            await finish(command);
            await reached(command + 1);
            expect(turns[command]?.body).toContain(`COMMAND_${command}_42`);
            expect(turns[command]?.tools).toEqual(turns[0]?.tools);
          }
          const access = wakes.mock.calls.flatMap(([, target, options]) =>
            target === key && options?.operatorAuthority ? [options.operatorAuthority.scopes] : [],
          );
          expect(access.at(-1)).toEqual(scopeLimit);
        },
      ),
      signal,
    );
  },
);

it(
  "a chat started by an automation keeps the automation's tools when its background command finishes",
  { timeout: 120_000 },
  async ({ signal }) => {
    await withinTest(
      withAutomationChat(
        {
          creatorEnds: "before",
          toolsAllow: ["sessions_create", "sessions_list", "exec", "process"],
        },
        async ({ turns, finish, reached }) => {
          expect(turns[0]?.tools).toContain("exec");
          expect(turns[0]?.tools).not.toContain("write");
          await finish(1);
          await reached(2);
          expect(turns[1]?.tools).toEqual(turns[0]?.tools);
        },
      ),
      signal,
    );
  },
);

it(
  "a chat started by a person continues after a Gateway restart",
  { timeout: 120_000 },
  async ({ signal }) => {
    await withinTest(
      withAutomationChat(
        { creatorEnds: "before", startedBy: "person" },
        async ({ fixture, turns, finish, reached }) => {
          await finish(1);
          await reached(2);
          await fixture.restart();
          await reached(3);
          await finish(3);
          await reached(4);
          expect(turns[3]?.body).toContain("COMMAND_3_42");
        },
      ),
      signal,
    );
  },
);

it(
  "a chat started by an automation shows a result from before a Gateway restart and continues with a message",
  { timeout: 120_000 },
  async ({ signal }) => {
    await withinTest(
      withAutomationChat(
        { creatorEnds: "before" },
        async ({ fixture, key, turns, finish, reached }) => {
          await finish(1);
          await reached(2);
          await fixture.restart();
          const sessionId = loadSessionEntry({ agentId: "main", sessionKey: key })?.sessionId;
          assert(sessionId);
          await vi.waitFor(
            async () =>
              expect(
                await loadTranscriptEvents({ agentId: "main", sessionKey: key, sessionId }),
              ).toContainEqual(
                expect.objectContaining({
                  type: "custom_message",
                  content: expect.stringContaining("Exec "),
                  display: true,
                  excludeFromContext: false,
                }),
              ),
            { timeout: 30_000, interval: 50 },
          );
          expect(turns).toHaveLength(2);
          await sendChatAndWait(fixture.client, key, "Continue with the work.");
          await reached(3);
          expect(turns).toHaveLength(3);
          const shown = (
            await loadTranscriptEvents({ agentId: "main", sessionKey: key, sessionId })
          )
            .filter(isIndexedSessionEntry)
            .find((event) => event.type === "custom_message" && event.display);
          assert(shown?.type === "custom_message" && typeof shown.content === "string");
          const result = shown.content.slice(shown.content.indexOf("Exec "));
          expect(turns[2]?.body.split(JSON.stringify(result).slice(1, -1))).toHaveLength(2);
          await finish(3);
          await reached(4);
          expect(turns[3]?.body).toContain("COMMAND_3_42");
        },
      ),
      signal,
    );
  },
);

it.for(["once", "again"] as const)(
  "another chat can message a chat started by an automation that has run %s",
  { timeout: 120_000 },
  async (runs, { signal }) => {
    await withinTest(
      withAutomationChat({ creatorEnds: "before" }, async ({ key, sendNote, runAgain }) => {
        if (runs === "again") {
          await runAgain();
        }
        expect(await sendNote()).toMatch(/"status\\*":\s*\\*"accepted/);
        const sessionId = loadSessionEntry({ agentId: "main", sessionKey: key })?.sessionId;
        assert(sessionId);
        await vi.waitFor(
          async () => {
            const received = JSON.stringify(
              await loadTranscriptEvents({ agentId: "main", sessionKey: key, sessionId }),
            );
            expect(received).toContain(NOTE);
            expect(received).toContain("Note received.");
          },
          { timeout: 30_000, interval: 50 },
        );
      }),
      signal,
    );
  },
);
