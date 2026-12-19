import fs from "node:fs/promises";
import path from "node:path";
import { inspect } from "node:util";
import {
  AcpxRuntime as BaseAcpxRuntime,
  createAgentRegistry,
  type AcpSessionRecord,
} from "acpx/runtime";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resetGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { runInHarnessToolAuthorityForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { appendSqliteSessionTranscriptEventForTest } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { renderAgentCommand } from "./command-line.js";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import { harnessSessionKey } from "./harness-session-key.js";
import * as nativeAgents from "./native-agents.js";
import {
  ownerRuntimeOptions,
  packagedPiCli,
  promptJson,
  runPrompt,
} from "./runtime-process.test-support.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";
import { AcpxRuntime } from "./runtime.js";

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
  prepareRuntime?: (context: { agentId: string; sessionId: string; request: string }) => Promise<{
    runtime: CompleteAcpRuntime;
    agent: string;
    command: string[];
    modelId: string;
  }>,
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
  const fixture = await prepareRuntime?.({ agentId, sessionId, request });
  const modelId = fixture?.modelId ?? "test-model";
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
    model: { api: "acp", id: modelId, contextWindow: 128_000 },
    modelId,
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
      runtime: fixture?.runtime ?? runtime,
      agent: fixture?.agent ?? "fixture",
      harnessId: fixture ? `acp-${fixture.agent}` : "acp-fixture",
      label: "Fixture ACP",
      command: fixture?.command ?? ["fixture"],
      generationSignal: new AbortController().signal,
    }),
  );
  expect(streamMock.consume, inspect(result.terminal)).toHaveBeenCalledOnce();
  const text: string = streamMock.consume.mock.calls.at(-1)?.[0]?.turn?.text ?? "";
  return Object.assign((marker: string) => text.split(marker).length - 1, {
    terminal: result.terminal,
  });
}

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

it.each([
  { prompted: true, saveFailure: "none" },
  { prompted: false, saveFailure: "none" },
  { prompted: true, saveFailure: "before" },
  { prompted: true, saveFailure: "after" },
])("replays Pi migration ($prompted, save: $saveFailure)", async ({ prompted, saveFailure }) => {
  const modelId = prompted && saveFailure === "none" ? "initial" : "selected";
  let continueAfterRestart: (() => Promise<void>) | undefined;
  await fs.writeFile(path.join(state.workspaceDir, "AGENTS.md"), "BOOTSTRAP-RULES\n");
  const previousCommand = "C:\\adapters\\PI-ACP.BAT";
  const { consumeAcpTurnStream } = await vi.importActual<
    typeof import("openclaw/plugin-sdk/acp-runtime")
  >("openclaw/plugin-sdk/acp-runtime");
  streamMock.consume.mockImplementation(consumeAcpTurnStream);
  const runtimes: AcpxRuntime[] = [];
  let nativeHistoryPath = "";
  const migration: {
    firstSave?: { actual: AcpSessionRecord | undefined; expected: Partial<AcpSessionRecord> };
    checkpoints: {
      record: AcpSessionRecord | undefined;
      status: Awaited<ReturnType<AcpxRuntime["getStatus"]>>;
    }[];
  } = { checkpoints: [] };
  try {
    const replay = await resumeAfterInterruptedRequest(
      [
        ...(prompted
          ? [
              input("original", "ORIGINAL Pi question", "run-0"),
              reply("answer", "ORIGINAL Pi answer", (request) => `${request}:acp:assistant`),
            ]
          : []),
        input("other", "MISSED question for another agent", "run-other"),
        reply("other-answer", "MISSED-ANSWER from another agent", () => "run-other:assistant"),
        input("current", "CURRENT question", "run-current"),
      ],
      undefined,
      async ({ agentId, sessionId, request }) => {
        const directory = path.join(state.root, "peer");
        await fs.mkdir(directory);
        const options = ownerRuntimeOptions(state.root, {
          agent: "pi",
          args: ["--model-controls"],
          cwd: state.workspaceDir,
        });
        const command = options.agentRegistry.resolve("pi");
        if (!Array.isArray(command)) {
          throw new Error("Expected fixture argv");
        }
        const registry = createAgentRegistry({ overrides: { pi: command } });
        vi.spyOn(nativeAgents, "createAcpxAgentRegistry").mockReturnValue(registry);
        const create = () => {
          const runtime = new AcpxRuntime({ ...options, agentRegistry: registry });
          runtimes.push(runtime);
          return runtime;
        };
        const seed = create();
        const target: Parameters<AcpxRuntime["ensureSession"]>[0] = {
          agentId,
          sessionKey: harnessSessionKey(agentId, "acp-pi", sessionId),
          agent: "pi",
          agentCommand: command,
          mode: "persistent",
          bridgeSession: { agentId, sessionKey: `agent:agent-1:${sessionId}`, native: true },
          cwd: state.workspaceDir,
        };
        const handle = await seed.ensureSession(target);
        if (prompted) {
          expect(await promptJson(seed, handle, "ORIGINAL Pi question", request)).toMatchObject({
            history: ["ORIGINAL Pi question"],
          });
        }
        await seed.shutdown();
        const record = await options.sessionStore.load(handle.acpxRecordId!);
        if (!record) {
          throw new Error("Missing saved Pi session");
        }
        expect(record.acpx?.session_origin).toBe("new");
        expect(record.lastRequestId).toBe(prompted ? request : undefined);
        await options.sessionStore.save({
          ...record,
          agentCommand: renderAgentCommand([previousCommand]),
          agentArgv: [previousCommand],
          acpx: {
            ...record.acpx,
            session_options: {
              ...record.acpx?.session_options,
              model: "retired-model",
            },
          },
        });
        const save = options.sessionStore.save.bind(options.sessionStore);
        const failure = new Error("migration checkpoint failed");
        let failedSave = false;
        vi.spyOn(options.sessionStore, "save").mockImplementation(async (next) => {
          const reject =
            saveFailure !== "none" &&
            !failedSave &&
            !next.closed &&
            next.agentCommand === renderAgentCommand(command);
          if (reject) {
            failedSave = true;
            if (saveFailure === "before") {
              throw failure;
            }
          }
          await save(next);
          if (!migration.firstSave && next.agentCommand === renderAgentCommand(command)) {
            migration.firstSave = {
              actual: await options.sessionStore.load(next.acpxRecordId),
              expected: {
                acpxRecordId: record.acpxRecordId,
                acpSessionId: record.acpSessionId,
                agentCommand: renderAgentCommand(command),
                agentArgv: command,
                lastRequestId: record.lastRequestId,
                acpx: { session_origin: record.acpx?.session_origin },
              },
            };
          }
          if (reject) {
            throw failure;
          }
        });
        let runtime = create();
        nativeHistoryPath = path.join(directory, `${handle.backendSessionId}.json`);
        if (saveFailure !== "none") {
          const originalHistory = await fs.readFile(nativeHistoryPath);
          await expect(runtime.ensureSession(target)).rejects.toThrow(failure);
          await runtime.shutdown();
          expect(failedSave).toBe(true);
          const retained = await options.sessionStore.load(handle.acpxRecordId!);
          expect(retained?.acpx?.reset_on_next_ensure).not.toBe(true);
          expect(retained).toMatchObject({
            acpSessionId: record.acpSessionId,
            lastRequestId: record.lastRequestId,
            acpx: { session_origin: record.acpx?.session_origin },
          });
          expect(await fs.readFile(nativeHistoryPath)).toEqual(originalHistory);
          runtime = create();
          const retried = await runtime.ensureSession(target);
          expect(retried.backendSessionId).toBe(handle.backendSessionId);
        }
        if (!prompted) {
          const migrated = await runtime.ensureSession(target);
          await runtime.setModel({ handle: migrated, model: "selected" });
          migration.checkpoints.push({
            record: await options.sessionStore.load(migrated.acpxRecordId!),
            status: await runtime.getStatus({ handle: migrated }),
          });
          await runtime.shutdown();
          runtime = create();
          const reloaded = await runtime.ensureSession(target);
          migration.checkpoints.push({
            record: await options.sessionStore.load(reloaded.acpxRecordId!),
            status: await runtime.getStatus({ handle: reloaded }),
          });
        }
        if (modelId === "initial") {
          continueAfterRestart = async () => {
            expect(await options.sessionStore.load(handle.acpxRecordId!)).toMatchObject({
              acpSessionId: handle.backendSessionId,
              acpx: { session_options: { model: modelId } },
            });
            const before = JSON.parse(await fs.readFile(nativeHistoryPath, "utf8"));
            await runtime.shutdown();
            runtime = create();
            const reloaded = await runtime.ensureSession(target);
            expect(reloaded.acpxRecordId).toBe(handle.acpxRecordId);
            expect(await promptJson(runtime, reloaded, "CONTINUED Pi question")).toMatchObject({
              sessionId: handle.backendSessionId,
              currentModelId: modelId,
              history: [...before.history, "CONTINUED Pi question"],
            });
          };
        }
        return { runtime, agent: "pi", command, modelId };
      },
    );
    expect(replay.terminal).toEqual({ kind: "ok" });
    const received = JSON.parse(await fs.readFile(nativeHistoryPath, "utf8"));
    expect(received.currentModelId).toBe(modelId);
    expect(received.history).toHaveLength(prompted ? 2 : 1);
    if (prompted) {
      expect(received.history[0]).toBe("ORIGINAL Pi question");
    }
    const outgoing: string = received.history.at(-1);
    expect(outgoing).not.toContain("ORIGINAL Pi");
    expect(outgoing.split("MISSED question for another agent")).toHaveLength(2);
    expect(outgoing.split("MISSED-ANSWER from another agent")).toHaveLength(2);
    expect(outgoing.split("BOOTSTRAP-RULES")).toHaveLength(prompted ? 1 : 2);
    expect(outgoing.split("CURRENT question")).toHaveLength(2);
    assert(migration.firstSave);
    expect(migration.firstSave.actual).toMatchObject(migration.firstSave.expected);
    for (const checkpoint of migration.checkpoints) {
      expect(checkpoint.record).toMatchObject(migration.firstSave.expected);
      expect(checkpoint.status).toMatchObject({
        sessionOrigin: "new",
        backendSessionId: migration.firstSave.expected.acpSessionId,
        models: { currentModelId: "selected" },
      });
      expect(checkpoint.status.lastRequestId).toBeUndefined();
    }
    if (modelId === "initial") {
      assert(continueAfterRestart);
      await continueAfterRestart();
    }
  } finally {
    for (const runtime of runtimes) {
      await runtime.shutdown();
    }
  }
});

it.skipIf(process.platform === "win32")(
  "seeds fresh Pi context when the saved session is only in a removed wrapper's store",
  async () => {
    const runtimes: AcpxRuntime[] = [];
    try {
      await fs.writeFile(path.join(state.workspaceDir, "AGENTS.md"), "BOOTSTRAP-RULES\n");
      const bin = path.join(state.root, "bin");
      await fs.mkdir(bin);
      await fs.writeFile(path.join(bin, "pi"), `#!${process.execPath}\n${packagedPiCli("")}\n`, {
        mode: 0o755,
      });
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
      vi.stubEnv("PI_ACP_PI_COMMAND", undefined);
      const privateHome = path.join(state.root, "private-home");
      const currentHome = path.join(state.root, "current-home");
      const privateAgent = path.join(privateHome, "agent");
      await fs.mkdir(privateHome);
      await fs.mkdir(currentHome);
      const registry = nativeAgents.createAcpxAgentRegistry({});
      const launch = registry.inspect("pi")?.launch;
      assert(launch?.kind === "installed" && launch.argv.length === 2);
      const command = launch.argv;
      const previousLauncher = path.join(privateHome, "pi-acp", "dist", "index.js");
      await fs.mkdir(path.dirname(previousLauncher), { recursive: true });
      await fs.symlink(command[1]!, previousLauncher);
      const previousCommand = [command[0]!, previousLauncher];
      const options = ownerRuntimeOptions(state.root, {
        agent: "pi",
        agentRegistry: registry,
        cwd: state.workspaceDir,
        agentProcessEnv: {
          HOME: currentHome,
          PI_CODING_AGENT_DIR: path.join(currentHome, "agent"),
        },
      });
      let originalHistory: Buffer | undefined;
      let historyPath = "";
      let originalId = "";
      let freshId = "";
      let recordId = "";
      let attemptedResumeIds: (string | undefined)[] = [];
      let missingAttempt: Promise<unknown> | undefined;
      const { consumeAcpTurnStream } = await vi.importActual<
        typeof import("openclaw/plugin-sdk/acp-runtime")
      >("openclaw/plugin-sdk/acp-runtime");
      streamMock.consume.mockImplementation(consumeAcpTurnStream);
      const { appendSessionTranscriptMessageByIdentityStrict } = await vi.importActual<
        typeof import("openclaw/plugin-sdk/session-transcript-runtime")
      >("openclaw/plugin-sdk/session-transcript-runtime");
      transcriptMock.appendStrict.mockImplementation(
        appendSessionTranscriptMessageByIdentityStrict,
      );
      const replay = await resumeAfterInterruptedRequest(
        [
          input("original", "ORIGINAL Pi question", "run-0"),
          reply("answer", "ORIGINAL Pi answer", (request) => `${request}:acp:assistant`),
          input("other", "MISSED other-agent question", "run-other"),
          input("current", "CURRENT question", "run-current"),
        ],
        undefined,
        async ({ agentId, sessionId, request }) => {
          const target = {
            agentId,
            sessionKey: harnessSessionKey(agentId, "acp-pi", sessionId),
            agent: "pi",
            agentCommand: command,
            mode: "persistent" as const,
            bridgeSession: { agentId, sessionKey: `agent:agent-1:${sessionId}`, native: true },
            cwd: state.workspaceDir,
            model: "example/test-model",
          };
          const previous = new AcpxRuntime({
            ...options,
            agentRegistry: createAgentRegistry({ overrides: { pi: previousCommand } }),
            agentProcessEnv: { HOME: privateHome, PI_CODING_AGENT_DIR: privateAgent },
          });
          runtimes.push(previous);
          const original = await previous.ensureSession({
            ...target,
            agentCommand: previousCommand,
          });
          expect(
            await runPrompt(previous, {
              handle: original,
              text: "ORIGINAL Pi question",
              mode: "prompt",
              requestId: request,
            }),
          ).toMatchObject({ text: expect.stringContaining("OK"), result: { status: "completed" } });
          await previous.shutdown();
          originalId = original.backendSessionId!;
          recordId = original.acpxRecordId!;
          historyPath = path.join(privateAgent, "sessions", `${originalId}.jsonl`);
          originalHistory = await fs.readFile(historyPath);
          expect(originalHistory.toString()).toContain("ORIGINAL Pi question");
          expect((await options.sessionStore.load(recordId))?.lastRequestId).toBe(request);
          await fs.unlink(previousLauncher);
          const runtime = new AcpxRuntime(options);
          runtimes.push(runtime);
          const ensure = vi.spyOn(BaseAcpxRuntime.prototype, "ensureSession");
          const fresh = await runtime.ensureSession(target);
          attemptedResumeIds = ensure.mock.calls.map(([request]) => request.resumeSessionId);
          missingAttempt = ensure.mock.results[0]?.value;
          ensure.mockRestore();
          assert(fresh.backendSessionId);
          freshId = fresh.backendSessionId;
          expect(freshId).not.toBe(originalId);
          const status = await runtime.getStatus({ handle: fresh });
          expect(status).toMatchObject({
            sessionOrigin: "new",
            models: { currentModelId: "example/test-model" },
          });
          expect(status.lastRequestId).toBeUndefined();
          return { runtime, agent: "pi", command, modelId: "example/test-model" };
        },
      );
      expect(replay.terminal, inspect(replay.terminal)).toEqual({ kind: "ok" });
      const saved = await options.sessionStore.load(recordId);
      expect(saved?.acpSessionId).toBe(freshId);
      expect(saved?.agentArgv).toEqual(command);
      const received = await fs.readFile(
        path.join(currentHome, "agent", "sessions", `${freshId}.jsonl`),
        "utf8",
      );
      expect(await fs.readFile(historyPath)).toEqual(originalHistory);
      for (const text of [
        "ORIGINAL Pi question",
        "ORIGINAL Pi answer",
        "MISSED other-agent question",
        "BOOTSTRAP-RULES",
        "CURRENT question",
      ]) {
        expect(received.split(text)).toHaveLength(2);
      }
      expect(attemptedResumeIds).toEqual([originalId, undefined]);
      await expect(missingAttempt).rejects.toMatchObject({ code: -32002 });
    } finally {
      for (const runtime of runtimes) {
        await runtime.shutdown();
      }
      vi.unstubAllEnvs();
    }
  },
);
