import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { loadExactSessionEntry, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import {
  onTrustedInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { respond } from "./gateway.sessions-send-provenance.provider-test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

const restartNotice = "The Gateway restarted while you were working.";
const parent = "agent:main:main";
const requester = "agent:main:dashboard:requester";
const requesterPrompt = "REQUESTER_PROMPT";
const visiblePrompt = "VISIBLE_PROMPT";
const childTask = "CHILD_TASK";
const childResult = "CHILD_RESULT";

type Request = {
  chat: "requester" | "visible" | "child" | "other";
  turn: string;
  toolOutput: boolean;
};

function readRequest(body: string): Request {
  const { input } = JSON.parse(body) as { input: Array<Record<string, unknown>> };
  const users = JSON.stringify(input.filter((item) => item.role === "user"));
  const previous = input.findLastIndex(
    (item) => item.role === "assistant" || item.type === "function_call",
  );
  return {
    chat: users.includes(requesterPrompt)
      ? "requester"
      : users.includes(visiblePrompt)
        ? "visible"
        : users.includes(childTask)
          ? "child"
          : "other",
    turn: JSON.stringify(input.slice(previous + 1)),
    toolOutput: input.at(-1)?.type === "function_call_output",
  };
}

const waitForIdle = (sessionKey: string) =>
  vi.waitFor(
    () => expect(loadExactSessionEntry({ agentId: "main", sessionKey })?.entry.status).toBe("done"),
    { timeout: 10_000 },
  );

function createTurnFixture(
  name: string,
  answer: (request: Request, response: ServerResponse) => string | undefined,
) {
  const requests: Request[] = [];
  const fixture = createChatFixture(name, {
    configure: (cfg) => ({
      ...cfg,
      agents: { defaults: { ...cfg.agents?.defaults, utilityModel: "" } },
      plugins: { slots: { memory: "none" } },
      tools: { profile: "coding", toolSearch: false, sessions: { visibility: "all" } },
    }),
    async respond(body, _sessionId, response) {
      if (body.includes("conversationLabelSource")) {
        return "Task";
      }
      const request = readRequest(body);
      requests.push(request);
      return answer(request, response);
    },
  });
  return { fixture, requests };
}

it(
  "returns a visible child's result to its parent after two restarts",
  { timeout: 150_000 },
  async ({ signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("visible-child-twice"), async () => {
      const reached = [createDeferred(), createDeferred()];
      let round = 0;
      const links: Array<string | undefined> = [];
      const exported = new Map<string, string>();
      const traceId = "a".repeat(32);
      onTestFinished(
        registerDiagnosticTracePropagationBridge({
          resolveTraceContext(trace, purpose) {
            const spanId = trace.spanId && exported.get(trace.spanId);
            return spanId
              ? { traceId, spanId, traceFlags: "01", exportEligible: purpose === "restart" }
              : undefined;
          },
        }),
      );
      onTestFinished(
        onTrustedInternalDiagnosticEvent(
          (event, _metadata, data) => {
            if (
              event.type === "harness.run.started" &&
              event.trace?.spanId &&
              event.sessionKey !== parent
            ) {
              links.push(data.restartTraceparent);
              exported.set(event.trace.spanId, String(links.length).repeat(16));
            }
          },
          { include: ["harness.run.started"] },
        ),
      );
      const { fixture, requests } = createTurnFixture(
        "visible-child-twice",
        ({ chat, turn, toolOutput }, response) => {
          if (chat === "requester") {
            if (toolOutput || !turn.includes(requesterPrompt)) {
              return "REQUESTER_DONE";
            }
            respond(response, { name: "sessions_spawn", args: { task: childTask, visible: true } });
            return undefined;
          }
          if (round < reached.length) {
            reached[round]!.resolve();
            return undefined;
          }
          return childResult;
        },
      );
      const requesterTurns = () => requests.filter(({ chat }) => chat === "requester");
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          await fixture.client.request("chat.send", {
            sessionKey: parent,
            message: requesterPrompt,
            idempotencyKey: randomUUID(),
          });
          for (const interrupted of reached) {
            await withinTest(interrupted.promise, signal);
            await waitForIdle(parent);
            round++;
            await fixture.restart();
          }
          await vi.waitFor(
            () =>
              expect(
                requesterTurns()
                  .slice(2)
                  .map(({ turn }) => turn.includes(childResult)),
                "parent received the result once and was not resumed",
              ).toEqual([true]),
            { timeout: 30_000 },
          );
          expect(fixture.errors).toEqual([]);
          await waitForDiagnosticEventsDrained();
          expect(links).toEqual([
            undefined,
            `00-${traceId}-1111111111111111-01`,
            `00-${traceId}-2222222222222222-01`,
          ]);
        },
        () => fixture.close(),
      );
    }),
);

it.for(["sessions_send", "goal"] as const)(
  "resumes a %s turn in the visible task where it was running",
  { timeout: 120_000 },
  async (kind, { signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions(`visible-turn-${kind}`), async () => {
      const target = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:kept-task",
        sessionId: randomUUID(),
      };
      const oldRun = randomUUID();
      const reached = createDeferred();
      let restarted = false;
      const { fixture, requests } = createTurnFixture(
        `visible-turn-${kind}`,
        ({ chat, turn, toolOutput }, response) => {
          if (restarted) {
            return "RECOVERED";
          }
          if (toolOutput) {
            return "STARTED";
          }
          if (chat === "requester") {
            respond(response, {
              name: "sessions_send",
              args: { sessionKey: target.sessionKey, message: visiblePrompt, timeoutSeconds: 0 },
            });
            return undefined;
          }
          if (kind === "goal" && !turn.includes("Advance the active goal")) {
            return "STEP_DONE";
          }
          reached.resolve();
          return undefined;
        },
      );
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          await replaceSessionEntry(target, {
            sessionId: target.sessionId,
            updatedAt: Date.now(),
            status: "done",
            createdVia: "spawn",
            spawnedBy: parent,
            spawnDepth: 1,
          });
          await replaceSessionEntry(
            { agentId: target.agentId, sessionKey: parent },
            { sessionId: randomUUID(), updatedAt: Date.now(), status: "done" },
          );
          subagentRuns.set(
            oldRun,
            createSubagentRunRecord({
              runId: oldRun,
              childSessionKey: target.sessionKey,
              childAgentId: target.agentId,
              childSessionIdentity: { sessionId: target.sessionId },
              requesterSessionKey: parent,
              requesterAgentId: target.agentId,
              expectsCompletionMessage: false,
              endedAt: 1,
            }),
          );
          await fixture.client.request("chat.send", {
            sessionKey: kind === "sessions_send" ? requester : target.sessionKey,
            message: kind === "sessions_send" ? requesterPrompt : visiblePrompt,
            idempotencyKey: randomUUID(),
            ...(kind === "goal"
              ? { intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() } }
              : {}),
          });
          await withinTest(reached.promise, signal);
          if (kind === "sessions_send") {
            await waitForIdle(requester);
          }
          const before = requests.length;
          restarted = true;
          await fixture.restart();
          await vi.waitFor(
            () =>
              expect(
                requests
                  .slice(before)
                  .filter(({ turn }) => turn.includes(restartNotice))
                  .map(({ chat }) => chat),
                "only the interrupted chat resumed",
              ).toEqual(["visible"]),
            { timeout: 20_000 },
          );
          expect(fixture.errors).toEqual([]);
        },
        () => fixture.close(),
        () => {
          subagentRuns.delete(oldRun);
        },
      );
    }),
);
