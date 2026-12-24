import fs from "node:fs/promises";
import path from "node:path";
import { inspect } from "node:util";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resetGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { runInHarnessToolAuthorityForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { appendSqliteSessionTranscriptEventForTest } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import { promptJson, withProcessRuntime } from "./runtime-process.test-support.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const streamMock = vi.hoisted(() => ({ consume: vi.fn() }));
vi.mock("openclaw/plugin-sdk/acp-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/acp-runtime")>()),
  consumeAcpTurnStream: streamMock.consume,
}));
const transcriptMock = vi.hoisted(() => ({ appendStrict: vi.fn() }));
vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/session-transcript-runtime")>()),
  appendSessionTranscriptMessageByIdentityStrict: transcriptMock.appendStrict,
}));

let state: OpenClawTestState;
beforeEach(async () => {
  state = await createOpenClawTestState({ prefix: "acpx-replay-", applyEnv: true });
  resetGlobalHookRunner();
  streamMock.consume
    .mockReset()
    .mockResolvedValue({ sawOutput: true, terminalStatus: "completed" });
  transcriptMock.appendStrict.mockReset().mockImplementation(async (params: never) => ({
    kind: "result" as const,
    result: { message: (params as { message: unknown }).message, anchor: { entryId: "a1" } },
  }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await state.cleanup();
});

type Step =
  | { kind: "user"; name: string; text: string; runId: string; steerTargetRunId?: string }
  | { kind: "assistant"; name: string; text: string; key: (request: string) => string }
  | { kind: "compaction"; firstKept: string };

const input = (name: string, text: string, runId: string): Step => ({
  kind: "user",
  name,
  text,
  runId,
});
const steer = (name: string, text: string, steerTargetRunId: string): Step => ({
  kind: "user",
  name,
  text,
  runId: `${name}-run`,
  steerTargetRunId,
});
const reply = (name: string, text: string, key: (request: string) => string): Step => ({
  kind: "assistant",
  name,
  text,
  key,
});
const compaction = (firstKept: string): Step => ({ kind: "compaction", firstKept });

function messageFor(
  step: Exclude<Step, { kind: "compaction" }>,
  request: string,
  timestamp: number,
) {
  if (step.kind === "user") {
    return {
      role: "user",
      content: step.text,
      timestamp,
      idempotencyKey: `${step.runId}:user`,
      ...(step.steerTargetRunId ? { __openclaw: { steerTargetRunId: step.steerTargetRunId } } : {}),
    };
  }
  return {
    role: "assistant",
    content: [{ type: "text", text: step.text }],
    api: "acp",
    provider: "acpx",
    model: "test-model",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    stopReason: "stop",
    timestamp,
    idempotencyKey: step.key(request),
  };
}

const UNREACHED_ATTEMPT_DEADLINE_MS = 2 ** 31 - 1;
let sessionCount = 0;
async function resumeAfterInterruptedRequest(
  steps: Step[],
  status?: { sessionOrigin?: "new" | "resume"; backendSessionId?: string },
  session?: Pick<CompleteAcpRuntime, "ensureSession" | "getStatus">,
) {
  const agentId = "agent-1";
  sessionCount += 1;
  const sessionId = `replay-${sessionCount}`;
  const scope = {
    agentId,
    sessionId,
    sessionKey: `agent:agent-1:${sessionId}`,
    storePath: resolveStorePath(undefined, { agentId }),
  };
  await upsertSessionEntry({ ...scope, entry: { sessionId, updatedAt: 1 } });
  await appendSqliteSessionTranscriptEventForTest({
    ...scope,
    event: { type: "session", id: sessionId, version: 3, cwd: state.workspaceDir },
  });
  const ids = new Map<string, string>();
  let request = "";
  let timestamp = 0;
  for (const step of steps) {
    timestamp += 1;
    if (step.kind === "compaction") {
      await appendSqliteSessionTranscriptEventForTest({
        ...scope,
        event: {
          type: "compaction",
          id: `compaction-${timestamp}`,
          parentId: [...ids.values()].at(-1) ?? null,
          timestamp: new Date(timestamp).toISOString(),
          summary: "SUMMARY of earlier context",
          firstKeptEntryId: ids.get(step.firstKept),
          tokensBefore: 100,
        },
      });
      continue;
    }
    const appended = await appendSessionTranscriptMessageByIdentity({
      ...scope,
      message: messageFor(step, request, timestamp),
      now: timestamp,
    });
    if (!appended) {
      throw new Error(`${step.name} was not appended`);
    }
    ids.set(step.name, appended.messageId);
    request ||= `${appended.messageId}:acp:interrupted`;
  }
  const current = ids.get("current") ?? "";
  const runtime = {
    advertisesAntigravity: vi.fn(async () => false),
    advertisesHttpMcp: vi.fn(async () => false),
    advertisesSystemPromptAppend: vi.fn(async () => false),
    getCapabilities: vi.fn(async () => ({ controls: [], steer: true })),
    getStatus: vi.fn(async () => ({
      models: { currentModelId: "test-model" },
      ...(status ?? { lastRequestId: request }),
    })),
    setModel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    ensureSession: vi.fn(async () => ({
      sessionKey: "native-1",
      runtimeSessionName: "native-1",
      backend: "acpx",
    })),
    ...session,
  } as unknown as CompleteAcpRuntime;
  let persisted = false;
  const attempt = {
    agentId,
    config: {},
    hostCapabilities: {
      assertActive: () => {},
      requestApproval: vi.fn(),
      waitForApproval: vi.fn(),
    },
    model: { api: "acp", id: "test-model", contextWindow: 128_000 },
    modelId: "test-model",
    prompt: "CURRENT question",
    provider: "acpx",
    runId: "run-current",
    sessionFile: "session.json",
    sessionId,
    sessionKey: scope.sessionKey,
    timeoutMs: UNREACHED_ATTEMPT_DEADLINE_MS,
    userTurnTranscriptRecorder: {
      hasPersisted: () => persisted,
      isBlocked: () => false,
      getAdmissionReceipt: () => ({ entryId: current }),
      resolveMessage: async () => undefined,
      persistApproved: vi.fn(async () => {
        persisted = true;
      }),
      markSentToProvider: vi.fn(),
    },
    workspaceDir: state.workspaceDir,
  } as unknown as AgentHarnessAttemptParamsV2;
  const result = await runInHarnessToolAuthorityForTest(attempt, "acpx", async (prepared) =>
    runAcpHarnessAttempt({
      input: prepared as AgentHarnessAttemptParamsV2,
      runtime,
      agent: "fixture",
      harnessId: "acp-fixture",
      label: "Fixture ACP",
      command: ["fixture"],
      generationSignal: new AbortController().signal,
    }),
  );
  expect(streamMock.consume, inspect(result.terminal)).toHaveBeenCalledOnce();
  const text: string = streamMock.consume.mock.calls.at(-1)?.[0]?.turn?.text ?? "";
  return (marker: string) => text.split(marker).length - 1;
}

it("seeds a moved session with the intervening agent's reply and the current turn once", async () => {
  await withProcessRuntime("acpx-moved-replay", async ({ runtime, directory }) => {
    const sessionKey = "agent:agent-1:replay";
    const target = {
      sessionKey,
      agent: "fixture",
      mode: "persistent" as const,
      bridgeSession: { sessionKey, native: true, contained: true },
    };
    const first = await runtime.ensureSession(target);
    await promptJson(runtime, first, "EARLIER question", "run-a");
    const count = await resumeAfterInterruptedRequest(
      [
        input("earlier", "EARLIER question", "run-a"),
        reply("answer", "EARLIER answer", () => "run-a:acp:assistant"),
        input("other", "OTHER question", "run-b"),
        reply("other-answer", "OTHER agent answer", () => "run-b:assistant"),
        input("current", "CURRENT question", "run-current"),
      ],
      undefined,
      {
        ensureSession: () => runtime.ensureSession({ ...target, cwd: directory }),
        getStatus: runtime.getStatus.bind(runtime),
      },
    );
    expect(
      [
        "EARLIER question",
        "EARLIER answer",
        "OTHER question",
        "OTHER agent answer",
        "CURRENT question",
      ].map(count),
    ).toEqual([1, 1, 1, 1, 1]);
  });
});

it("does not resend steers the interrupted request received", async () => {
  const count = await resumeAfterInterruptedRequest([
    input("original", "ORIGINAL review the change", "run-0"),
    reply("partial", "PARTIAL looking", (request) => `${request}:acp:tool:t1:call`),
    steer("steer", "STEER also check the tests", "run-0"),
    input("before", "MISSED-BEFORE queued note", "run-3"),
    input("after", "MISSED-AFTER later note", "run-5"),
    input("current", "CURRENT question", "run-current"),
  ]);
  expect(count("STEER")).toBe(0);
  expect(count("ORIGINAL")).toBe(0);
  expect(count("MISSED-BEFORE")).toBe(1);
  expect(count("MISSED-AFTER")).toBe(1);
  expect(count("CURRENT")).toBe(1);
});

it("keeps the compaction cut when the received steer was its first kept entry", async () => {
  const count = await resumeAfterInterruptedRequest([
    input("original", "ORIGINAL review the change", "run-0"),
    steer("steer", "STEER also check the tests", "run-0"),
    input("before", "MISSED-BEFORE queued note", "run-3"),
    compaction("steer"),
    input("after", "MISSED-AFTER later note", "run-5"),
    input("current", "CURRENT question", "run-current"),
  ]);
  expect(count("STEER")).toBe(0);
  expect(count("ORIGINAL")).toBe(0);
  expect(count("SUMMARY")).toBe(1);
  expect(count("MISSED-BEFORE")).toBe(1);
  expect(count("MISSED-AFTER")).toBe(1);
  expect(count("CURRENT")).toBe(1);
});

it("replays a steer a fallback received before its first reply", async () => {
  const count = await resumeAfterInterruptedRequest([
    input("original", "ORIGINAL review the change", "run-0"),
    steer("steer", "STEER-FALLBACK sent to the fallback", "run-0"),
    reply("fallback", "FALLBACK answered", () => "run-0:fallback:assistant"),
    input("current", "CURRENT question", "run-current"),
  ]);
  expect(count("STEER-FALLBACK")).toBe(1);
  expect(count("FALLBACK answered")).toBe(1);
  expect(count("ORIGINAL")).toBe(0);
  expect(count("CURRENT")).toBe(1);
});

it("replays steers another turn or agent received", async () => {
  const count = await resumeAfterInterruptedRequest([
    input("original", "ORIGINAL review the change", "run-0"),
    reply("fallback", "FALLBACK answered", () => "run-0:fallback:assistant"),
    steer("steer-fallback", "STEER-FALLBACK sent to the fallback", "run-0"),
    input("other", "OTHER-TURN on another agent", "run-3"),
    steer("steer-other", "STEER-OTHER sent to that turn", "run-3"),
    input("current", "CURRENT question", "run-current"),
  ]);
  expect(count("FALLBACK answered")).toBe(1);
  expect(count("STEER-FALLBACK")).toBe(1);
  expect(count("OTHER-TURN")).toBe(1);
  expect(count("STEER-OTHER")).toBe(1);
  expect(count("CURRENT")).toBe(1);
});

it.each([
  { label: "a new session", status: { sessionOrigin: "new" as const }, expected: 1 },
  {
    label: "a resumed session",
    status: { sessionOrigin: "resume" as const, backendSessionId: "native-source" },
    expected: 0,
  },
  {
    label: "a forked session",
    status: { sessionOrigin: "resume" as const, backendSessionId: "native-fork" },
    expected: 0,
  },
])("seeds chat history and startup files only into $label", async ({ status, expected }) => {
  await fs.writeFile(path.join(state.workspaceDir, "AGENTS.md"), "BOOTSTRAP-RULES\n");
  const count = await resumeAfterInterruptedRequest(
    [
      input("earlier", "EARLIER chat note", "run-0"),
      reply("answer", "EARLIER-ANSWER from another agent", () => "run-0:other:assistant"),
      input("current", "CURRENT question", "run-current"),
    ],
    status,
  );
  expect(count("EARLIER chat note")).toBe(expected);
  expect(count("EARLIER-ANSWER")).toBe(expected);
  expect(count("BOOTSTRAP-RULES")).toBe(expected);
  expect(count("CURRENT")).toBe(1);
});
