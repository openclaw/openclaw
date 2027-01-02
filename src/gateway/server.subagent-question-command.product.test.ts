import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { isCompletionCheckRequest } from "../../test/helpers/openai-responses-sse.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { listRunningSessions } from "../agents/bash-process-registry.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";

const createScenarios = (names: readonly string[]) =>
  names.map((name) => {
    const nonce = randomUUID();
    return {
      name,
      nonce,
      prompt: `PARENT_${nonce}`,
      task: `CHILD_${nonce}`,
      middleTask: `MIDDLE_${nonce}`,
      question: `QUESTION_${nonce}`,
      answer: `ANSWER_${nonce}`,
      result: `RESULT_${nonce}`,
      parentBodies: [] as string[],
      childBodies: [] as string[],
      middleBodies: [] as string[],
      parentGate: Promise.withResolvers<void>(),
    };
  });

it.skipIf(process.platform === "win32").each([
  {
    when: "once in one process",
    names: ["answered", "exit during the question turn", "busy requester", "hidden requester"],
  },
  { when: "at least once across a restart", names: ["restart"] },
])(
  "delivers a question asked beside a running command $when",
  { timeout: 240_000 },
  async ({ names }) => {
    const scenarios = createScenarios(names);
    await withOpenClawTestState(
      {
        label: "subagent-question-command",
        env: {
          ...KERNEL_TEST_ENV,
          VITEST: process.env.VITEST,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
        },
      },
      async (state) => {
        const release = (nonce: string) => path.join(state.workspaceDir, `${nonce}-release`);
        const fixture = createChatFixture("subagent-question-command", {
          configure: (config) => ({
            ...config,
            plugins: { slots: { memory: "none" } },
            tools: {
              profile: "coding",
              toolSearch: false,
              exec: { host: "gateway", mode: "full" },
            },
          }),
          respond: async (body, _sessionId, response) => {
            if (body.includes("conversationLabelSource")) {
              return "Question test";
            }
            if (isCompletionCheckRequest(body)) {
              return "NO_REPLY";
            }
            const parent = scenarios.find((entry) => body.includes(entry.prompt));
            if (parent) {
              const call = parent.parentBodies.push(body);
              if (call === 1) {
                writeToolCall(response, "sessions_spawn", {
                  task: parent.name === "hidden requester" ? parent.middleTask : parent.task,
                  runtime: "subagent",
                  context: "isolated",
                  cleanup: "keep",
                  completionTarget: "parent",
                });
                return undefined;
              }
              if (call === 2) {
                if (parent.name === "busy requester" || parent.name === "restart") {
                  await parent.parentGate.promise;
                }
                writeToolCall(response, "sessions_yield", {});
                return undefined;
              }
              if (
                call === 3 &&
                (parent.name === "answered" || parent.name === "exit during the question turn")
              ) {
                if (parent.name === "exit during the question turn") {
                  await parent.parentGate.promise;
                }
                const sessionKey = /Answer with sessions_send to (\S+) and mode/.exec(body)?.[1];
                writeToolCall(response, "sessions_send", {
                  sessionKey,
                  mode: "resume",
                  message: parent.answer,
                });
                return undefined;
              }
              return "Parent saw it.";
            }
            const middle = scenarios.find((entry) => body.includes(entry.middleTask));
            if (middle) {
              const call = middle.middleBodies.push(body);
              if (call === 1) {
                writeToolCall(response, "sessions_spawn", {
                  task: middle.task,
                  runtime: "subagent",
                  context: "isolated",
                  cleanup: "keep",
                });
                return undefined;
              }
              if (call === 2) {
                writeToolCall(response, "sessions_yield", {});
                return undefined;
              }
              return "Middle finished.";
            }
            const child = scenarios.find((entry) => body.includes(entry.task));
            if (!child) {
              throw new Error("only fixture conversations may call this provider");
            }
            const call = child.childBodies.push(body);
            if (call === 1) {
              writeToolCall(response, "exec", {
                command: `until [ -e ${JSON.stringify(release(child.nonce))} ]; do sleep 0.1; done; echo COMMAND_'DONE'_${child.nonce}`,
                yieldMs: 10,
                timeoutSeconds: 170,
              });
              return undefined;
            }
            if (call === 2) {
              writeToolCall(response, "sessions_yield", {
                waitFor: "message",
                acknowledgment: child.question,
              });
              return undefined;
            }
            if (call === 3 && child.name === "answered") {
              writeToolCall(response, "sessions_yield", {});
              return undefined;
            }
            return child.result;
          },
        });
        const settle = (assertion: () => void) => vi.waitFor(assertion, { timeout: 60_000 });
        const running = (nonce: string) =>
          listRunningSessions().some((session) => session.command.includes(release(nonce)));
        await runQaGatewayFixture(
          async () => {
            await fixture.start();
            const run = async (scenario: (typeof scenarios)[number]) => {
              const { nonce, parentBodies, childBodies, question } = scenario;
              const { key: sessionKey } = await fixture.client.request<{ key: string }>(
                "sessions.create",
                { agentId: "main", label: scenario.name },
              );
              await fixture.client.request("chat.send", {
                sessionKey,
                message: scenario.prompt,
                idempotencyKey: randomUUID(),
              });
              if (["busy requester", "restart", "hidden requester"].includes(scenario.name)) {
                await settle(() =>
                  expect(
                    [...subagentRuns.values()].find((entry) => entry.task.includes(scenario.task))
                      ?.pauseReason,
                  ).toBe("sessions_yield"),
                );
              } else {
                await settle(() => expect(parentBodies.at(-1)?.includes(question)).toBe(true));
              }
              expect(running(nonce)).toBe(true);
              if (scenario.name === "answered") {
                expect(parentBodies.at(-1)).toContain("A command exit can resume it first");
              }
              if (scenario.name === "restart") {
                const restarted = fixture.restart();
                scenario.parentGate.resolve();
                await restarted;
                await settle(() => expect(parentBodies.at(-1)?.includes(question)).toBe(true));
                await settle(() =>
                  expect(parentBodies.at(-1)?.includes(scenario.result)).toBe(true),
                );
                expect(parentBodies.at(-1)).toContain(question);
                expect(childBodies.at(-1)).toContain(
                  "The Gateway restarted while you were working",
                );
                return;
              }
              if (scenario.name === "answered") {
                await settle(() =>
                  expect(childBodies.at(-1)?.includes(scenario.answer)).toBe(true),
                );
                expect(running(nonce)).toBe(true);
              }
              expect(existsSync(release(nonce))).toBe(false);
              writeFileSync(release(nonce), "");
              await settle(() =>
                expect(childBodies.at(-1)?.includes(`COMMAND_DONE_${nonce}`)).toBe(true),
              );
              if (["busy requester", "exit during the question turn"].includes(scenario.name)) {
                await settle(() =>
                  expect(
                    [...subagentRuns.values()].some((entry) =>
                      entry.completion?.resultText?.includes(scenario.result),
                    ),
                  ).toBe(true),
                );
              }
              if (scenario.name === "hidden requester") {
                expect(childBodies.at(-1)).toContain(
                  "Your requester did not get the acknowledgment",
                );
                await settle(() => expect(scenario.middleBodies.at(-1)).toContain(scenario.result));
                expect(scenario.middleBodies.at(-1)).not.toContain(question);
                return;
              }
              scenario.parentGate.resolve();
              await settle(() => expect(parentBodies.at(-1)?.includes(scenario.result)).toBe(true));
              expect(parentBodies.at(-1)!.split(question)).toHaveLength(2);
              if (scenario.name === "exit during the question turn") {
                expect(parentBodies.at(-1)).toMatch(
                  /Task resume requires a currently paused native child|The target task ended or was cancelled; no message was sent/,
                );
                expect(childBodies.some((body) => body.includes(scenario.answer))).toBe(false);
                expect(childBodies).toHaveLength(3);
              }
            };
            const results = await Promise.allSettled(scenarios.map(run));
            expect(
              results.flatMap((result, index) =>
                result.status === "rejected"
                  ? [`${scenarios[index]!.name}: ${String(result.reason?.stack).slice(0, 6000)}`]
                  : [],
              ),
            ).toEqual([]);
            expect(fixture.errors).toEqual([]);
          },
          async () => {
            for (const scenario of scenarios) {
              scenario.parentGate.resolve();
            }
            await fixture.close();
          },
        );
      },
    );
  },
);
