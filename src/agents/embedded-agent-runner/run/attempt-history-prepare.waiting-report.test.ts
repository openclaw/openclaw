import path from "node:path";
import { afterEach, assert, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../../../test/helpers/user-message.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import { resetSessionEntryLifecycle } from "../../../config/sessions/session-accessor.lifecycle.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { createStageTimingTracker } from "../../../shared/stage-timing.js";
import { cleanupSessionStateForTest } from "../../../test-utils/session-state-cleanup.js";
import { withContextHandoff } from "../../harness/context-handoff.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../../stream-message-shared.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { settleSubagentCompletionInHistory } from "../../subagents/completion/subagent-completion-admission.store.js";
import { seedSubagentCompletionOwner } from "../../subagents/completion/subagent-completion-admission.test-helpers.js";
import { subagentRuns } from "../../subagents/registry/subagent-registry-memory.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import { prepareEmbeddedAttemptHistory } from "./attempt-history-prepare.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    for (const stateDir of tempDirs.dirs) {
      await cleanupSessionStateForTest({ stateDir });
    }
    cleanup();
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
    subagentRuns.clear();
  });
});

const REPORT = "failed: provider timeout";

const LIMITED = { agents: { defaults: { contextHandoff: { windowShare: 0.08 } } } };

type Target = { agentId: string; sessionId: string; sessionKey: string; storePath: string };

async function prepareRequest(
  target: Target,
  dir: string,
  params: { provider: string; window: number },
  question: string,
  limits: Partial<typeof LIMITED> = LIMITED,
) {
  const userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
    target: { ...target, sessionEntry: undefined },
    input: { text: question, timestamp: Date.now() },
    updateMode: "none",
  });
  await userTurnTranscriptRecorder.persistApproved();
  assert(userTurnTranscriptRecorder.getAdmissionReceipt()?.idempotencyKey);
  const reopened = await SessionManager.openAsync(target, dir);
  const agent = { state: { messages: reopened.buildSessionContext().messages } };
  const model = {
    api: "openai-completions",
    provider: params.provider,
    id: "model",
    contextWindow: params.window,
  };
  await prepareEmbeddedAttemptHistory(
    {
      attempt: {
        model,
        modelId: "model",
        provider: params.provider,
        sessionId: target.sessionId,
        sessionKey: target.sessionKey,
        contextTokenBudget: params.window,
        replayCurrentTranscript: true,
        userTurnTranscriptRecorder,
        config: { ...limits, session: { store: target.storePath } },
      },
      prepared: {
        systemPrompt: { systemPromptText: "System" },
        sessionRuntime: {
          agentSession: {
            compactionEnabled: true,
            activeSession: {
              agent,
              get messages() {
                return agent.state.messages;
              },
            },
            settingsManager: SettingsManager.inMemory(),
          },
          boundary: {},
          sessionManager: reopened,
          toolResultPromptProjectionState: createToolResultPromptProjectionState(),
          transcriptPolicy: {},
          transport: { effectiveExtraParams: {} },
          state: { systemPromptText: "System" },
        },
        toolCatalog: {
          toolSearchRunPlan: {
            capabilityToolNames: new Set(),
            replayAllowedToolNames: new Set(),
          },
        },
      },
      setup: {
        sessionAgentId: "main",
        effectiveWorkspace: dir,
        prepStages: createStageTimingTracker(() => 0),
      },
    } as unknown as Parameters<typeof prepareEmbeddedAttemptHistory>[0],
    () => undefined,
  );
  return agent.state.messages;
}

async function openChat() {
  const dir = tempDirs.make("openclaw-waiting-report-");
  vi.stubEnv("OPENCLAW_STATE_DIR", dir);
  setRuntimeConfigSnapshot({});
  const target = {
    agentId: "main",
    sessionId: "waiting-report",
    sessionKey: "agent:main:waiting",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
  return { dir, target };
}

const reply = (text: string, timestamp: number) => ({
  ...buildAssistantMessage({
    model: { api: "openai-completions", provider: "first", id: "model" },
    content: [{ type: "text", text }],
    stopReason: "stop",
    usage: buildUsageWithNoCost({}),
  }),
  timestamp,
});

async function sendAfterReport(params: { provider: string; replyChars: number; window: number }) {
  const { dir, target } = await openChat();
  const startedAt = Date.now() - 10_000;
  const manager = await SessionManager.openAsync(target, dir);
  await manager.appendMessageAsync(makeUserMessage("Start the audit", startedAt));
  await manager.appendMessageAsync(reply("Started audit-7.", startedAt + 1));
  await manager.appendMessageAsync(makeUserMessage("Explain the plan", startedAt + 2));
  await manager.appendMessageAsync(reply("p".repeat(params.replyChars), startedAt + 3));
  const child = createSubagentRunRecord({
    runId: "audit-7",
    label: "Audit the backup",
    childSessionKey: "agent:main:subagent:audit",
    requesterSessionKey: target.sessionKey,
    requesterAgentId: target.agentId,
    requesterStorePath: target.storePath,
    expectsCompletionMessage: true,
    startedAt,
    endedAt: startedAt + 4,
    outcome: { status: "error", error: "provider timeout" },
  });
  seedSubagentCompletionOwner({ subagent: child });
  await settleSubagentCompletionInHistory({ subagent: child });
  const stored = (await SessionManager.openAsync(target, dir)).buildSessionContext().messages;
  expect(JSON.stringify(stored)).toContain(REPORT);
  const sent = await prepareRequest(target, dir, params, "What did the audit find?");
  return { dir, target, sent };
}

it("sends a waiting subagent report to the model that wrote the last reply", async () => {
  const { sent } = await sendAfterReport({ provider: "first", replyChars: 6_000, window: 16_000 });
  expect(JSON.stringify(sent)).toContain(REPORT);
});

it.each([
  [16_000, 6_000],
  [200_000, 70_000],
])(
  "sends a waiting subagent report after a switch (%i-token window, %i-char last reply)",
  async (window, replyChars) => {
    const { sent } = await sendAfterReport({ provider: "second", replyChars, window });
    expect(JSON.stringify(sent)).toContain(REPORT);
  },
);

it("keeps the switch view unchanged on the next request after a reopen", async () => {
  const params = { provider: "second", replyChars: 6_000, window: 16_000 };
  const { dir, target, sent } = await sendAfterReport(params);
  expect(JSON.stringify(sent)).not.toContain("p".repeat(6_000));
  const manager = await SessionManager.openAsync(target, dir);
  await manager.appendMessageAsync(
    withContextHandoff(
      { ...reply("It found a key.", Date.now()), provider: "second" },
      { omitted: 2 },
    ),
  );
  const next = await prepareRequest(target, dir, params, "Which key?");
  const content = (messages: readonly unknown[]) =>
    messages.map((message) => Reflect.get(message as object, "content"));
  expect(content(next).slice(0, sent.length)).toEqual(content(sent));
  expect(next).toHaveLength(sent.length + 2);
});

async function openChatWithTurns() {
  const chat = await openChat();
  let timestamp = Date.now() - 100_000;
  const say = async (user: string, answer: string) => {
    const manager = await SessionManager.openAsync(chat.target, chat.dir);
    await manager.appendMessageAsync(makeUserMessage(user, timestamp++));
    await manager.appendMessageAsync(reply(answer, timestamp++));
  };
  return { ...chat, say };
}

const second = { provider: "second", window: 16_000 };
const count = (text: string, part: string) => text.split(part).length - 1;

it.each([
  ["whole", {}],
  ["shortened", LIMITED],
])("shows a new model nothing from before a reset (%s chat)", async (size, limits) => {
  const { dir, target, say } = await openChatWithTurns();
  await say("OLD GOAL", `OLD ANSWER ${"o".repeat(3_000)}`);
  await resetSessionEntryLifecycle({
    agentId: target.agentId,
    storePath: target.storePath,
    target: { canonicalKey: target.sessionKey, storeKeys: [target.sessionKey] },
    resetBoundary: { context: "clear", reason: "reset", cwd: dir },
    buildNextEntry: ({ currentEntry }) => {
      assert(currentEntry);
      return { ...currentEntry, updatedAt: currentEntry.updatedAt + 1 };
    },
  });
  await say("NEW GOAL", `NEW ANSWER ${"n".repeat(3_000)}`);
  await say("NEW FOLLOW-UP", `LATER ANSWER ${"l".repeat(3_000)}`);
  const sent = JSON.stringify(await prepareRequest(target, dir, second, "Continue", limits));
  expect(sent).not.toContain("OLD GOAL");
  expect(sent).not.toContain("OLD ANSWER");
  expect(count(sent, "NEW GOAL")).toBe(1);
  expect(count(sent, "NEW FOLLOW-UP")).toBe(1);
  expect(sent.includes("NEW ANSWER")).toBe(size === "whole");
});

it("keeps the chat shortened when the database reopens before the new model replies", async () => {
  const { dir, target, say } = await openChatWithTurns();
  await say("GOAL", `FIRST ANSWER ${"a".repeat(3_000)}`);
  await say("FOLLOW-UP", `LAST ANSWER ${"b".repeat(3_000)}`);
  const before = JSON.stringify(await prepareRequest(target, dir, second, "FIRST QUESTION"));
  await cleanupSessionStateForTest({ stateDir: dir });
  const after = JSON.stringify(await prepareRequest(target, dir, second, "SECOND QUESTION"));
  expect(before).not.toContain("FIRST ANSWER");
  expect(after).not.toContain("FIRST ANSWER");
  for (const text of ["GOAL", "FOLLOW-UP", "LAST ANSWER", "FIRST QUESTION"]) {
    expect(count(after, text)).toBe(1);
  }
});
