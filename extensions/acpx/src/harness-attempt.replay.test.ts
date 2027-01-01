import fs from "node:fs/promises";
import path from "node:path";
import { inspect } from "node:util";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { resetGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { runInHarnessToolAuthorityForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  type SessionTurnHistory,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { appendSqliteSessionTranscriptEventForTest } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import type { NativeSessionBindings } from "./native-session-binding.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const streamMock = vi.hoisted(() => ({ consume: vi.fn() }));
vi.mock("openclaw/plugin-sdk/acp-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/acp-runtime")>()),
  consumeAcpTurnStream: streamMock.consume,
}));
const transcriptMock = vi.hoisted(() => ({ appendStrict: vi.fn() }));
vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/session-transcript-runtime")>()),
  createSessionTurnHistory: (scope: object): SessionTurnHistory => ({
    append: async (messages) => {
      const saved = [];
      for (const message of messages) {
        saved.push((await transcriptMock.appendStrict({ ...scope, message })).result);
      }
      return saved;
    },
    user: async (persist) => {
      await persist();
    },
  }),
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
  | {
      kind: "assistant";
      name: string;
      text: string;
      key: (request: string) => string;
      privateCompletion?: boolean;
    }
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
    ...(step.privateCompletion ? { display: false, excludeFromContext: true } : {}),
  };
}

const UNREACHED_ATTEMPT_DEADLINE_MS = 2 ** 31 - 1;
let sessionCount = 0;
async function resumeAfterInterruptedRequest(
  steps: Step[],
  status?: {
    sessionOrigin?: "new" | "resume";
    backendSessionId?: string;
    lastRequestId?: string;
  },
  host?: {
    earlier: string | Error | undefined;
    agent?: string;
    refused?: string;
    ensured?: unknown[];
    bindings?: NativeSessionBindings;
    cancelAtEnsure?: AbortController;
    abortSignal?: AbortSignal;
    closePrevious?: (target: unknown) => void | Promise<void>;
  },
  recorded = true,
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
  const entries = new Map<string, unknown>();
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
    const message = messageFor(step, request, timestamp);
    const appended = await appendSessionTranscriptMessageByIdentity({
      ...scope,
      message,
      now: timestamp,
    });
    if (!appended) {
      throw new Error(`${step.name} was not appended`);
    }
    ids.set(step.name, appended.messageId);
    entries.set(step.name, { type: "message", id: appended.messageId, message });
    if (step.kind === "user") {
      request ||= `${appended.messageId}:acp:interrupted`;
    }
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
    findSession: vi.fn(async (target: { sessionKey: string }) =>
      host?.closePrevious ? { ...target, backendSessionId: "previous-native" } : undefined,
    ),
    close: vi.fn(async (target: unknown) => host?.closePrevious?.(target)),
    shutdown: vi.fn(async () => {}),
    ensureSession: vi.fn(async (target: unknown) => {
      host?.ensured?.push(target);
      host?.cancelAtEnsure?.abort(new Error("Fixture setup cancelled"));
      return { sessionKey: "native-1", runtimeSessionName: "native-1", backend: "acpx" };
    }),
  } as unknown as CompleteAcpRuntime;
  let persisted = false;
  const attempt = {
    agentId,
    abortSignal: host?.abortSignal ?? host?.cancelAtEnsure?.signal,
    config: {},
    hostCapabilities: {
      assertActive: () => {},
      requestApproval: vi.fn(),
      waitForApproval: vi.fn(),
      ...(host && {
        findAcpRequest: async () => {
          if (host.earlier instanceof Error) {
            throw host.earlier;
          }
          return host.earlier && entries.get(host.earlier);
        },
      }),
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
    suppressNextUserMessagePersistence: !recorded,
    userTurnTranscriptRecorder: recorded
      ? {
          hasPersisted: () => persisted,
          isBlocked: () => false,
          getAdmissionReceipt: () => ({ entryId: current }),
          resolveMessage: async () => undefined,
          persistApproved: vi.fn(async () => {
            persisted = true;
          }),
          markSentToProvider: vi.fn(),
        }
      : undefined,
    workspaceDir: state.workspaceDir,
  } as unknown as AgentHarnessAttemptParamsV2;
  streamMock.consume.mockClear();
  const result = await runInHarnessToolAuthorityForTest(attempt, "acpx", async (prepared) =>
    runAcpHarnessAttempt({
      input: prepared as AgentHarnessAttemptParamsV2,
      runtime,
      agent: host?.agent ?? "fixture",
      harnessId: "acp-fixture",
      bindings: host?.bindings,
      label: "Fixture ACP",
      command: ["fixture"],
      generationSignal: new AbortController().signal,
    }),
  );
  if (host?.refused) {
    expect(inspect(result.terminal)).toContain(host.refused);
    expect(streamMock.consume).not.toHaveBeenCalled();
    return () => 0;
  }
  expect(streamMock.consume, inspect(result.terminal)).toHaveBeenCalledOnce();
  const text: string = streamMock.consume.mock.calls.at(-1)?.[0]?.turn?.text ?? "";
  return (marker: string) => text.split(marker).length - 1;
}

it.each([true, false])(
  "does not replay a completed private request (host lookup: %s)",
  async (lookup) => {
    const count = await resumeAfterInterruptedRequest(
      [
        input("original", "ORIGINAL private request", "run-0"),
        reply(
          "partial",
          "ALREADY-RECEIVED private tool context",
          (request) => `${request}:acp:tool:t1:call`,
        ),
        {
          kind: "assistant",
          name: "private",
          text: "PRIVATE hidden reply",
          key: (request) => `${request}:acp:assistant`,
          privateCompletion: true,
        },
        input("missed", "MISSED queued note", "run-1"),
        input("current", "CURRENT question", "run-current"),
      ],
      undefined,
      lookup ? { earlier: "private" } : undefined,
    );
    expect(count("ALREADY-RECEIVED")).toBe(0);
    expect(count("PRIVATE hidden reply")).toBe(0);
    expect(count("MISSED")).toBe(1);
    expect(count("CURRENT")).toBe(1);
  },
);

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

it("does not resend work a stopped request already saved", async () => {
  const count = await resumeAfterInterruptedRequest([
    input("original", "ORIGINAL review the change", "run-0"),
    reply("first", "SAVED-FIRST looking", (request) => `${request}:acp:text:1`),
    steer("steer", "STEER also check the tests", "run-0"),
    reply("second", "SAVED-SECOND answer", (request) => `${request}:acp:text:2`),
    reply("stopped", "UNSAVED-TAIL half a line", () => "run-0:aborted"),
    input("current", "CURRENT question", "run-current"),
  ]);
  expect(count("SAVED-FIRST")).toBe(0);
  expect(count("STEER")).toBe(0);
  expect(count("SAVED-SECOND")).toBe(0);
  expect(count("UNSAVED-TAIL")).toBe(1);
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

it("publishes the prepared binding and sends the queued prompt while the predecessor closes", async () => {
  const pending = {
    expectedRevision: "initial",
    operationId: "request-1",
    candidateRevision: "candidate-1",
  };
  const publish = vi.fn<NativeSessionBindings["publish"]>(async () => {});
  const ensured: unknown[] = [];
  const retire = Promise.withResolvers<void>();
  const closePrevious = vi.fn(() => retire.promise);
  const count = await resumeAfterInterruptedRequest(
    [
      input("previous", "PREVIOUS question", "run-0"),
      reply("answer", "PREVIOUS answer", () => "run-0:assistant"),
      input("current", "CURRENT question", "run-current"),
    ],
    { sessionOrigin: "new" },
    {
      earlier: undefined,
      ensured,
      closePrevious,
      bindings: {
        read: async () => ({ revision: "initial", pending }),
        reserve: vi.fn(),
        abandon: vi.fn(),
        publish,
      },
    },
  ).finally(retire.resolve);
  expect(ensured).toEqual([
    expect.objectContaining({
      sessionKey: expect.stringMatching(
        /^agent:agent-1:harness:acpx-binding:acp-fixture:.*:candidate-1$/,
      ),
    }),
  ]);
  expect(publish).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/^agent:agent-1:harness:acp-fixture:/),
    pending,
    expect.any(Function),
  );
  expect(closePrevious).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      handle: expect.objectContaining({ backendSessionId: "previous-native" }),
      discardPersistentState: false,
    }),
  );
  expect(publish.mock.invocationCallOrder[0]).toBeLessThan(
    closePrevious.mock.invocationCallOrder[0]!,
  );
  expect(publish.mock.invocationCallOrder[0]).toBeLessThan(
    streamMock.consume.mock.invocationCallOrder[0]!,
  );
  expect(count("PREVIOUS answer")).toBe(1);
  expect(count("CURRENT")).toBe(1);
});

it("abandons a cancelled candidate before releasing its uncommitted worker", async () => {
  const pending = {
    expectedRevision: "initial",
    operationId: "request-1",
    candidateRevision: "candidate-1",
  };
  const publish = vi.fn();
  const abandon = vi.fn<NativeSessionBindings["abandon"]>(async (_key, _refresh, assertCurrent) => {
    assertCurrent();
    return true;
  });
  await resumeAfterInterruptedRequest(
    [input("current", "CURRENT question", "run-current")],
    { sessionOrigin: "new" },
    {
      earlier: undefined,
      refused: "kind: 'aborted'",
      cancelAtEnsure: new AbortController(),
      bindings: {
        read: async () => ({ revision: "initial", pending }),
        reserve: vi.fn(),
        abandon,
        publish,
      },
    },
  );
  expect(publish).not.toHaveBeenCalled();
  expect(abandon).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/^agent:agent-1:harness:acp-fixture:/),
    pending,
    expect.any(Function),
  );
});

it("clears a cancelled publication through the pending-candidate comparison", async () => {
  const pending = {
    expectedRevision: "initial",
    operationId: "request-1",
    candidateRevision: "candidate-1",
  };
  const controller = new AbortController();
  const publish = vi.fn<NativeSessionBindings["publish"]>(async (_key, _pending, assertCurrent) => {
    controller.abort();
    assertCurrent();
  });
  const abandon = vi.fn<NativeSessionBindings["abandon"]>(async (_key, _pending, assertCurrent) => {
    assertCurrent();
    return true;
  });
  await resumeAfterInterruptedRequest(
    [input("current", "CURRENT question", "run-current")],
    { sessionOrigin: "new" },
    {
      earlier: undefined,
      refused: "kind: 'aborted'",
      abortSignal: controller.signal,
      bindings: {
        read: async () => ({ revision: "initial", pending }),
        reserve: vi.fn(),
        abandon,
        publish,
      },
    },
  );
  expect(publish).toHaveBeenCalledOnce();
  expect(abandon).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/^agent:agent-1:harness:acp-fixture:/),
    pending,
    expect.any(Function),
  );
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

const compactedAway = [
  input("original", "ORIGINAL review the change", "run-0"),
  reply("answer", "ANSWERED already", (request) => `${request}:acp:assistant`),
  input("before", "MISSED-BEFORE queued note", "run-3"),
  input("kept", "MISSED-KEPT kept note", "run-4"),
  compaction("kept"),
  input("after", "MISSED-AFTER later note", "run-5"),
  input("current", "CURRENT question", "run-current"),
];

it.each([
  { label: "its reply", steps: compactedAway, earlier: "answer", fullReads: 0 },
  {
    label: "only its prompt",
    steps: compactedAway.filter((step) => step.kind === "compaction" || step.name !== "answer"),
    earlier: "original",
    fullReads: 0,
  },
  {
    label: "its reply while the index rebuilds",
    steps: compactedAway,
    earlier: new Error("projection is rebuilding"),
    fullReads: 1,
  },
])("replays the kept history when a compaction dropped $label", async (testCase) => {
  const open = vi.spyOn(SessionManager, "openModelContextAsync");
  const count = await resumeAfterInterruptedRequest(testCase.steps, undefined, {
    earlier: testCase.earlier,
  });
  for (const marker of ["SUMMARY", "MISSED-KEPT", "MISSED-AFTER", "CURRENT"]) {
    expect(count(marker), marker).toBe(1);
  }
  for (const marker of ["ORIGINAL", "ANSWERED", "MISSED-BEFORE"]) {
    expect(count(marker), marker).toBe(0);
  }
  expect(open.mock.calls.filter(([, options]) => !options?.forkRead)).toHaveLength(
    testCase.fullReads,
  );
});

it("still refuses a request that is nowhere in a compacted chat", async () => {
  const open = vi.spyOn(SessionManager, "openModelContextAsync");
  await resumeAfterInterruptedRequest(
    compactedAway,
    { lastRequestId: "gone:acp:request" },
    { earlier: undefined, refused: "ACP conversation history cannot be reconciled" },
  );
  expect(open.mock.calls.filter(([, options]) => !options?.forkRead)).toEqual([]);
});

it.each([
  { label: "its own steer", between: [] },
  {
    label: "a steer of another turn",
    between: [input("other", "OTHER-TURN on another agent", "run-3")],
  },
])("sends the same prompt as a full read when the first kept entry is $label", async (testCase) => {
  const steps = [
    input("original", "ORIGINAL review the change", "run-0"),
    reply("partial", "PARTIAL looking", (request) => `${request}:acp:tool:t1:call`),
    ...testCase.between,
    steer("steer", "STEER also check the tests", "run-0"),
    input("before", "MISSED-BEFORE queued note", "run-4"),
    compaction("steer"),
    input("after", "MISSED-AFTER later note", "run-5"),
    input("current", "CURRENT question", "run-current"),
  ];
  const full = await resumeAfterInterruptedRequest(steps);
  const looked = await resumeAfterInterruptedRequest(steps, undefined, { earlier: "original" });
  const markers = ["STEER", "PARTIAL", "SUMMARY", "ORIGINAL", "MISSED-BEFORE", "MISSED-AFTER"];
  const counts = (count: typeof full) => markers.map((marker) => [marker, count(marker)]);
  expect(counts(looked)).toEqual(counts(full));
});

it.each([
  { label: "keeps startup files out after an earlier ACP reply", earlier: "answer", expected: 0 },
  { label: "adds startup files without an earlier ACP reply", earlier: undefined, expected: 1 },
])("$label in a compacted antigravity chat", async ({ earlier, expected }) => {
  await fs.writeFile(path.join(state.workspaceDir, "AGENTS.md"), "BOOTSTRAP-RULES\n");
  const open = vi.spyOn(SessionManager, "openModelContextAsync");
  const steps = compactedAway.filter(
    (step) => earlier || step.kind === "compaction" || step.name !== "answer",
  );
  const ensured: unknown[] = [];
  await resumeAfterInterruptedRequest(
    steps,
    { sessionOrigin: "resume" },
    { earlier, agent: "antigravity", ensured },
  );
  expect(inspect(ensured, { depth: null }).split("BOOTSTRAP-RULES").length - 1).toBe(expected);
  expect(open.mock.calls.filter(([, options]) => !options?.forkRead)).toEqual([]);
});

it.each([
  {
    label: "a received steer follows an older answer",
    steps: [
      reply("older", "OLDER answer", () => "run-0:other:assistant"),
      input("original", "ORIGINAL review the change", "run-1"),
      steer("steer", "STEER also check the tests", "run-1"),
      compaction("steer"),
      input("after", "MISSED-AFTER later note", "run-5"),
      input("current", "CURRENT question", "run-current"),
    ],
    earlier: "original",
    recorded: true,
  },
  {
    label: "an automatic turn keeps no user message",
    steps: [
      input("original", "ORIGINAL review the change", "run-0"),
      reply("answer", "ANSWERED already", (request) => `${request}:acp:assistant`),
      compaction("answer"),
    ],
    earlier: "answer",
    recorded: false,
  },
])("sends the same prompt as a full read when $label", async ({ steps, earlier, recorded }) => {
  const full = await resumeAfterInterruptedRequest(steps, undefined, undefined, recorded);
  const looked = await resumeAfterInterruptedRequest(steps, undefined, { earlier }, recorded);
  const markers = ["OLDER", "ORIGINAL", "STEER", "ANSWERED", "SUMMARY", "MISSED-AFTER"];
  const counts = (count: typeof full) => markers.map((marker) => [marker, count(marker)]);
  expect(counts(looked)).toEqual(counts(full));
});
