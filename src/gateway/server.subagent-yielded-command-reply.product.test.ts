import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { isCompletionCheckRequest } from "../../test/helpers/openai-responses-sse.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { listRunningSessions } from "../agents/bash-process-registry.js";
import { killAllControlledSubagentRuns } from "../agents/subagents/registry/subagent-control-kill.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { testing } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { getRuntimeConfig } from "../config/config.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";

const failure = "Check its last result before retrying.";
const refusal = "Fixture request refused";
const scenarios = [
  { name: "a silent last turn", yields: true, last: "NO_REPLY" },
  { name: "a visible last turn", yields: true, last: "Nothing new." },
  { name: "no yield", yields: false, last: "" },
  { name: "a service", yields: true, service: true, last: "" },
  { name: "a cancelled task", yields: true, cancel: true, last: "" },
  { name: "a stopped command", yields: true, stop: true, last: "" },
  { name: "a follow-up that waits too", yields: true, followup: true, last: "" },
  {
    name: "a follow-up that answers",
    yields: true,
    followup: true,
    status: "Still running.",
    last: "",
  },
  { name: "a follow-up that fails", yields: true, followup: true, fails: true, last: "" },
  {
    name: "an early reply, then a follow-up",
    yields: true,
    lateFollowup: true,
    last: "Nothing new.",
  },
  {
    name: "an early reply, then a follow-up that fails",
    yields: true,
    lateFollowup: true,
    fails: true,
    last: "",
  },
].map(
  (scenario: {
    name: string;
    yields: boolean;
    last: string;
    service?: boolean;
    cancel?: boolean;
    stop?: boolean;
    followup?: boolean;
    status?: string;
    lateFollowup?: boolean;
    fails?: boolean;
  }) => {
    const nonce = randomUUID();
    return Object.assign(scenario, {
      nonce,
      prompt: `PARENT_${nonce}`,
      task: `CHILD_${nonce}`,
      early: `EARLY_ANSWER_${nonce}`,
      childCalls: 0,
      parentCalls: 0,
      earlySent: false,
      lastTurnBody: "",
      parentReport: "",
      childKey: "",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "keeps a subagent's awaited command after a plain reply and reports both replies",
  { timeout: 300_000 },
  async () => {
    await withOpenClawTestState(
      {
        label: "subagent-yielded-command-reply",
        env: {
          ...KERNEL_TEST_ENV,
          VITEST: process.env.VITEST,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
        },
      },
      async (state) => {
        const release = (nonce: string, command: string) =>
          path.join(state.workspaceDir, `${nonce}-${command}`);
        const waitFor = (nonce: string, command: string) =>
          `until [ -e ${JSON.stringify(release(nonce, command))} ]; do sleep 0.1; done; echo ${command}_'DONE'_${nonce}`;
        const running = (nonce: string, command: string) =>
          listRunningSessions().some((session) =>
            session.command.includes(release(nonce, command)),
          );
        const fixture = createChatFixture("subagent-yielded-command-reply", {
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
              return "Command test";
            }
            const parent = scenarios.find((entry) => body.includes(entry.prompt));
            const child = parent ? undefined : scenarios.find((entry) => body.includes(entry.task));
            if (isCompletionCheckRequest(body)) {
              return "NO_REPLY";
            }
            if (parent) {
              parent.parentCalls++;
              if (parent.parentCalls === 1) {
                writeToolCall(response, "sessions_spawn", {
                  task: parent.task,
                  runtime: "subagent",
                  context: "isolated",
                  cleanup: "keep",
                  completionTarget: "parent",
                });
                return undefined;
              }
              const asksAgain = parent.followup || parent.lateFollowup;
              if (asksAgain && parent.parentCalls === 3) {
                writeToolCall(response, "sessions_send", {
                  sessionKey: parent.childKey,
                  mode: "followup",
                  timeoutSeconds: 0,
                  message: "How is it going?",
                });
                return undefined;
              }
              if (parent.parentCalls === 2 || (asksAgain && parent.parentCalls === 4)) {
                writeToolCall(response, "sessions_yield", {});
                return undefined;
              }
              parent.parentReport = body;
              return "Parent finished.";
            }
            assert(child, "only fixture conversations may call this provider");
            child.childCalls++;
            if (child.status && child.childCalls === 3) {
              return child.status;
            }
            if (child.followup && (child.childCalls === 2 || child.childCalls === 3)) {
              writeToolCall(response, "sessions_yield", {});
              return undefined;
            }
            if (child.lateFollowup && child.childCalls === 5) {
              writeToolCall(response, "sessions_yield", {});
              return undefined;
            }
            if (child.fails && child.childCalls > (child.followup ? 3 : 5)) {
              response.writeHead(400, { "content-type": "application/json" });
              response.end(
                JSON.stringify({
                  error: { type: "invalid_request_error", message: refusal },
                }),
              );
              return undefined;
            }
            if (child.childCalls <= 2) {
              writeToolCall(response, "exec", {
                command: waitFor(child.nonce, child.childCalls === 1 ? "FIRST" : "SECOND"),
                ...(child.service && child.childCalls === 2
                  ? { background: true }
                  : { yieldMs: 10 }),
                timeoutSeconds: 280,
              });
              return undefined;
            }
            if (child.yields && child.childCalls === 3) {
              writeToolCall(response, "sessions_yield", {});
              return undefined;
            }
            if (!child.earlySent) {
              child.earlySent = true;
              return child.early;
            }
            child.lastTurnBody = body;
            return child.last;
          },
        });
        const settle = <T>(assertion: () => T) => vi.waitFor(assertion, { timeout: 90_000 });
        await runQaGatewayFixture(
          async () => {
            await fixture.start();
            const run = async (scenario: (typeof scenarios)[number]) => {
              const { nonce } = scenario;
              const { key: sessionKey } = await fixture.client.request<{ key: string }>(
                "sessions.create",
                { agentId: "main", label: scenario.name },
              );
              await fixture.client.request("chat.send", {
                sessionKey,
                message: scenario.prompt,
                idempotencyKey: randomUUID(),
              });
              if (!scenario.yields) {
                await settle(() => expect(scenario.parentReport).toContain(scenario.early));
                await settle(() => {
                  expect(running(nonce, "FIRST")).toBe(false);
                  expect(running(nonce, "SECOND")).toBe(false);
                });
                expect(existsSync(release(nonce, "FIRST"))).toBe(false);
                expect(scenario.lastTurnBody).toBe("");
                return;
              }
              const child = () =>
                [...subagentRuns.values()].find((entry) => entry.task.includes(scenario.task));
              await settle(() => expect(child()?.pauseReason).toBe("sessions_yield"));
              scenario.childKey = child()!.childSessionKey;
              const childRuns = () =>
                [...subagentRuns.values()].filter(
                  (entry) => entry.childSessionKey === scenario.childKey,
                );
              const waits = () =>
                childRuns().filter((entry) => entry.pauseReason === "sessions_yield").length;
              const askAgain = async () => {
                await fixture.client.request("chat.send", {
                  sessionKey,
                  message: "Ask it for its status.",
                  idempotencyKey: randomUUID(),
                });
                const open = scenario.status ? 1 : 2;
                await settle(() => {
                  expect(childRuns().map((entry) => entry.execution.status)).toEqual([
                    "terminal",
                    "terminal",
                  ]);
                  expect(waits()).toBe(open);
                });
                await testing.sweepOnceForTests();
                expect(waits(), "a sweep closed a wait whose command still runs").toBe(open);
              };
              const settleWaits = async () => {
                await settle(async () => {
                  await testing.sweepOnceForTests();
                  expect(waits()).toBe(0);
                });
                const outcomes = childRuns().map((entry) => entry.execution.outcome);
                expect(JSON.stringify(outcomes)).not.toContain(failure);
                expect(outcomes.some((outcome) => outcome?.status === "error")).toBe(
                  scenario.fails === true,
                );
              };
              if (scenario.followup) {
                await askAgain();
                writeFileSync(release(nonce, "FIRST"), "");
                if (scenario.fails) {
                  await settleWaits();
                  await settle(() => expect(scenario.parentReport).toContain(refusal));
                  expect(scenario.parentReport).not.toContain(failure);
                  return;
                }
                await settle(() => expect(scenario.parentReport).toContain(scenario.early));
                await settleWaits();
                if (scenario.status) {
                  expect(scenario.parentReport).toContain(scenario.status);
                } else {
                  expect(scenario.parentCalls).toBe(5);
                }
                return;
              }
              await settle(() => expect(running(nonce, "SECOND")).toBe(true));
              writeFileSync(release(nonce, "FIRST"), "");
              await settle(() => expect(scenario.earlySent).toBe(true));
              if (scenario.service) {
                await settle(() => expect(scenario.parentReport).toContain(scenario.early));
                await settle(() => expect(running(nonce, "SECOND")).toBe(false));
                return;
              }
              await settle(() => expect(child()?.completion?.resultText).toBe(scenario.early));
              expect(running(nonce, "SECOND"), "the plain reply stopped the command").toBe(true);
              expect(scenario.parentReport).toBe("");
              if (scenario.lateFollowup) {
                await askAgain();
                writeFileSync(release(nonce, "SECOND"), "");
                await settleWaits();
                await settle(() => {
                  expect(scenario.parentReport).toContain(scenario.fails ? refusal : scenario.last);
                  expect(scenario.parentReport).toContain(scenario.early);
                });
                return;
              }
              if (scenario.cancel) {
                await killAllControlledSubagentRuns({
                  cfg: getRuntimeConfig(),
                  controller: {
                    controllerSessionKey: sessionKey,
                    controllerAgentId: "main",
                    callerSessionKey: sessionKey,
                    callerIsSubagent: false,
                    controlScope: "children",
                  },
                  runs: [child()!],
                });
                await settle(() => expect(running(nonce, "SECOND")).toBe(false));
                expect(scenario.lastTurnBody).toBe("");
                return;
              }
              if (scenario.stop) {
                const key = child()!.childSessionKey;
                const { sessionId, processes } = await fixture.client.request<{
                  sessionId: string;
                  processes: { processId: string; instanceId: string; status: string }[];
                }>("sessions.processes.list", { key });
                const command = processes.find((entry) => entry.status === "running")!;
                await fixture.client.request("sessions.processes.stop", {
                  key,
                  sessionId,
                  processId: command.processId,
                  instanceId: command.instanceId,
                });
                await settle(() => expect(scenario.parentReport).toContain(scenario.early));
                expect(running(nonce, "SECOND")).toBe(false);
                expect(scenario.lastTurnBody).toBe("");
                return;
              }
              writeFileSync(release(nonce, "SECOND"), "");
              await settle(() => expect(scenario.lastTurnBody).toContain(`SECOND_DONE_${nonce}`));
              await settle(() => expect(scenario.parentReport).toContain(scenario.early));
              if (scenario.last !== "NO_REPLY") {
                expect(scenario.parentReport).toContain(scenario.last);
              }
              expect(scenario.parentReport.split(scenario.early)).toHaveLength(2);
            };
            const results = await Promise.allSettled(scenarios.map(run));
            expect(
              results.flatMap((result, index) =>
                result.status === "rejected"
                  ? [`${scenarios[index]!.name}: ${String(result.reason)}`]
                  : [],
              ),
            ).toEqual([]);
            expect(fixture.errors).toEqual([]);
          },
          () => fixture.close(),
        );
      },
    );
  },
);
