// A child paused behind its own background command keeps the continuation it elected, whether that
// command finishes or is stopped. Stopping it settles the child from the sweeper with no new reply.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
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

const WAKE_MARKER = "[continuation:wake]";
// Long enough that the stopped child settles while its election still waits.
const ELECTION_DELAY_SECONDS = 25;

type Election = "bracket" | "continue_delegate" | "continue_work";

const scenarios = (
  [
    { name: "a bracket and a stopped command", elects: "bracket", stop: true },
    { name: "a bracket and a silent last turn", elects: "bracket", stop: false },
    { name: "continue_delegate and a stopped command", elects: "continue_delegate", stop: true },
    { name: "continue_work and a stopped command", elects: "continue_work", stop: true },
  ] satisfies { name: string; elects: Election; stop: boolean }[]
).map((scenario) => {
  const nonce = randomUUID();
  return Object.assign(scenario, {
    nonce,
    prompt: `PARENT_${nonce}`,
    task: `CHILD_${nonce}`,
    elected: `ELECTED_${nonce}`,
    early: `EARLY_ANSWER_${nonce}`,
    childCalls: 0,
    parentCalls: 0,
    electionSent: false,
    earlySent: false,
    electedTurns: 0,
    parentReport: "",
  });
});

it.skipIf(process.platform === "win32")(
  "runs a paused child's elected continuation once after its background command ends",
  { timeout: 300_000 },
  async () => {
    await withOpenClawTestState(
      {
        label: "continuation-stopped-command",
        env: {
          ...KERNEL_TEST_ENV,
          VITEST: process.env.VITEST,
          OPENCLAW_ALLOW_SLOW_REPLY_TESTS: "1",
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
        const fixture = createChatFixture("continuation-stopped-command", {
          configure: (config) => ({
            ...config,
            agents: {
              ...config.agents,
              defaults: {
                ...config.agents?.defaults,
                continuation: { enabled: true, defaultDelayMs: 0, minDelayMs: 0 },
              },
            },
            plugins: { slots: { memory: "none" } },
            tools: {
              profile: "coding",
              alsoAllow: ["continue_work", "continue_delegate"],
              toolSearch: false,
              exec: { host: "gateway", mode: "full" },
            },
          }),
          respond: async (body, _sessionId, response) => {
            if (body.includes("conversationLabelSource")) {
              return "Command test";
            }
            if (isCompletionCheckRequest(body)) {
              return "NO_REPLY";
            }
            const parent = scenarios.find((entry) => body.includes(entry.prompt));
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
              if (parent.parentCalls === 2) {
                writeToolCall(response, "sessions_yield", {});
                return undefined;
              }
              parent.parentReport = body;
              return "Parent finished.";
            }
            const child = scenarios.find((entry) => body.includes(entry.task));
            if (!child) {
              const delegate = scenarios.find((entry) => body.includes(entry.elected));
              assert(delegate, "only fixture conversations may call this provider");
              delegate.electedTurns++;
              return "Elected work done.";
            }
            if (child.elects === "continue_work" && body.includes(WAKE_MARKER)) {
              // A silent answer makes the runtime ask once more, so count wakes, not requests.
              child.electedTurns = body.split(WAKE_MARKER).length - 1;
              return "NO_REPLY";
            }
            child.childCalls++;
            if (child.childCalls <= 2) {
              writeToolCall(response, "exec", {
                command: waitFor(child.nonce, child.childCalls === 1 ? "FIRST" : "SECOND"),
                yieldMs: 10,
                timeoutSeconds: 280,
              });
              return undefined;
            }
            if (child.childCalls === 3) {
              writeToolCall(response, "sessions_yield", {});
              return undefined;
            }
            if (child.elects !== "bracket" && !child.electionSent) {
              child.electionSent = true;
              writeToolCall(response, child.elects, {
                ...(child.elects === "continue_work"
                  ? { reason: child.elected }
                  : { task: child.elected }),
                delaySeconds: ELECTION_DELAY_SECONDS,
              });
              return undefined;
            }
            if (!child.earlySent) {
              child.earlySent = true;
              return child.elects === "bracket"
                ? `${child.early}\n[[CONTINUE_DELEGATE: ${child.elected}]]`
                : child.early;
            }
            return "NO_REPLY";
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
              const child = () =>
                [...subagentRuns.values()].find(
                  (entry) =>
                    entry.task.includes(scenario.task) && entry.requesterSessionKey === sessionKey,
                );
              await settle(() => expect(child()?.pauseReason).toBe("sessions_yield"));
              await settle(() => expect(running(nonce, "SECOND")).toBe(true));
              writeFileSync(release(nonce, "FIRST"), "");
              await settle(() => expect(scenario.earlySent).toBe(true));
              await settle(() => expect(child()?.completion?.resultText).toBe(scenario.early));
              expect(child()?.pauseReason).toBe("sessions_yield");
              expect(running(nonce, "SECOND"), "the plain reply stopped the command").toBe(true);
              expect(scenario.parentReport).toBe("");
              expect(scenario.electedTurns, "the election ran before the child settled").toBe(0);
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
              } else {
                writeFileSync(release(nonce, "SECOND"), "");
              }
              await settle(() => expect(scenario.electedTurns).toBe(1));
              await settle(() => expect(scenario.parentReport).toContain(scenario.early));
              expect(scenario.parentReport).not.toContain(
                `[[CONTINUE_DELEGATE: ${scenario.elected}`,
              );
              expect(running(nonce, "SECOND")).toBe(false);
              await settle(() => expect(child()?.pauseReason).toBeUndefined());
            };
            const results = await Promise.allSettled(scenarios.map(run));
            expect(
              results.flatMap((result, index) =>
                result.status === "rejected"
                  ? [`${scenarios[index]!.name}: ${String(result.reason)}`]
                  : [],
              ),
            ).toEqual([]);
            expect(scenarios.map(({ name, electedTurns }) => ({ name, electedTurns }))).toEqual(
              scenarios.map(({ name }) => ({ name, electedTurns: 1 })),
            );
            expect(fixture.errors).toEqual([]);
          },
          () => fixture.close(),
        );
      },
    );
  },
);
