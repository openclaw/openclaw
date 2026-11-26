import { EventEmitter } from "node:events";
import type { CopilotClient, SessionEvent } from "@github/copilot-sdk";
import { expectDefined } from "@openclaw/normalization-core";
import type { AgentHarnessAttemptResult as AgentHarnessAttemptResultContract } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  agentHarnessAttemptTerminal,
  type AgentHarnessAttemptParamsV2,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import {
  createMockPluginRegistry,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { vi } from "vitest";
import { runCopilotAttempt as runCopilotAttemptImpl } from "./attempt.js";
import type { CopilotClientPool } from "./runtime.js";

export function createAttemptGate<T = void>() {
  const entered = createDeferred<void>();
  const released = createDeferred<T>();
  const wait = () => {
    entered.resolve();
    return released.promise;
  };
  return { entered: entered.promise, release: released.resolve, wait };
}

export async function awaitAttemptStage(stage: Promise<unknown>, attempt: Promise<unknown>) {
  const settled = attempt.then((result) => {
    throw new Error("Copilot attempt settled before the expected stage", { cause: result });
  });
  await Promise.race([stage, settled]);
}

export const projectAgentRunAttemptTerminal = agentHarnessAttemptTerminal.project;

type AgentHarnessAttemptResult = Extract<AgentHarnessAttemptResultContract, { terminal: unknown }>;

export function requireSession(sdk: FakeSdk): FakeSession {
  return expectDefined(sdk.sessions[0], "first Copilot SDK session");
}

export function requireCreateSessionConfig(sdk: FakeSdk): Record<string, unknown> {
  return expectDefined(sdk.createSession.mock.calls[0]?.[0], "Copilot createSession config");
}

export function requireResumeSessionConfig(sdk: FakeSdk): Record<string, unknown> {
  return expectDefined(sdk.resumeSession.mock.calls[0]?.[1], "Copilot resumeSession config");
}

export function flushAsync() {
  // Drain the in-flight delta and timeout continuations after SDK startup.
  const tick = () => Promise.resolve();
  return tick().then(tick).then(tick).then(tick).then(tick);
}

export function waitForEventLoopTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

export function emitToolResult(session: FakeSession, toolCallId: string, content: string) {
  session.emit("tool.execution_complete", { result: { content }, success: true, toolCallId });
}

export function emitToolRequest(
  session: FakeSession,
  toolCallId: string,
  name: string,
  message: Record<string, unknown>,
) {
  session.emit("assistant.message", { toolRequests: [{ name, toolCallId }], ...message });
  session.emit("tool.execution_start", { toolCallId, toolName: name });
}

export function userMessage(
  content = "hello",
  overrides: Partial<Extract<AgentMessage, { role: "user" }>> = {},
): Extract<AgentMessage, { role: "user" }> {
  return { role: "user", content, timestamp: 1, ...overrides };
}

export function replayState(sdkSessionId: string, replayInvalid = false) {
  return { sdkSessionId, replayInvalid, hadPotentialSideEffects: false };
}

export function installHooks(
  hooks: Record<string, Parameters<typeof createMockPluginRegistry>[0][number]["handler"]>,
) {
  initializeGlobalHookRunner(
    createMockPluginRegistry(
      Object.entries(hooks).map(([hookName, handler]) => ({ hookName, handler })),
    ),
  );
}

export function promptError(result: AgentHarnessAttemptResult) {
  return projectAgentRunAttemptTerminal(result.terminal).promptError;
}

export function expectNotCalled(...mocks: unknown[]) {
  for (const mock of mocks) {
    expect(mock).not.toHaveBeenCalled();
  }
}

export function expectHook(
  mock: unknown,
  event: object,
  context: object = { sessionId: "session-1" },
) {
  expect(mock).toHaveBeenCalledWith(
    expect.objectContaining(event),
    expect.objectContaining(context),
  );
}

export function makeUserTurnRecorder(message: Extract<AgentMessage, { role: "user" }>) {
  let blocked = false;
  let persisted = false;
  return {
    message,
    resolveMessage: vi.fn(async () => message),
    markRuntimePersistencePending: vi.fn(),
    markRuntimePersisted: vi.fn(() => {
      persisted = true;
    }),
    markBlocked: vi.fn(() => {
      blocked = true;
    }),
    hasPersisted: () => persisted,
    isBlocked: () => blocked,
    hasRuntimePersistencePending: () => false,
    getAdmissionReceipt: () => undefined,
    waitForRuntimePersistence: vi.fn(async () => undefined),
    persistApproved: vi.fn(async () => undefined),
    persistBlocked: vi.fn(async () => undefined),
    persistFallback: vi.fn(async () => undefined),
  } satisfies NonNullable<AgentHarnessAttemptParamsV2["userTurnTranscriptRecorder"]>;
}

export function makeImageModel() {
  return {
    api: "openai-responses",
    id: "gpt-4o",
    input: ["text", "image"],
    provider: "github-copilot",
  };
}

export function makeCopilotModel(
  overrides: Partial<AgentHarnessAttemptParamsV2["model"]> = {},
): AgentHarnessAttemptParamsV2["model"] {
  return {
    api: "openai-responses",
    id: "gpt-5",
    name: "GPT-5",
    provider: "github-copilot",
    baseUrl: "https://api.githubcopilot.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
    ...overrides,
  };
}

export function runCopilotAttempt(...[params, deps]: Parameters<typeof runCopilotAttemptImpl>) {
  return runInHarnessToolAuthorityForTest(params, "copilot", (admitted) =>
    runCopilotAttemptImpl(admitted, deps),
  );
}

export type SessionEventShape = Pick<SessionEvent, "id" | "parentId" | "timestamp"> & {
  data: Record<string, unknown>;
  type: string;
};
type SendFn = (options?: unknown) => Promise<string>;
type SendAndWaitFn = (options?: unknown) => Promise<SessionEventShape | undefined>;

export type FakeSession = ReturnType<typeof createFakeSession>;
export type FakeSdk = ReturnType<typeof makeFakeSdk>;
type SdkConfig = Record<string, unknown>;
type SessionHook = (session: FakeSession, cfg: SdkConfig) => void | Promise<void>;
type ResumeHook = (session: FakeSession, id: string, cfg: SdkConfig) => ReturnType<SessionHook>;
type SessionHooks = { onCreateSession?: SessionHook; onResumeSession?: ResumeHook };
const EVENT_META = { parentId: null, timestamp: "2024-01-01T00:00:00.000Z" };
const ASSISTANT_META = { messageId: "msg-1", model: "gpt-4o" };

function makeEvent(type: string, data: Record<string, unknown>): SessionEventShape {
  return { data, id: `${type}-id`, ...EVENT_META, type };
}

export function makeAssistantMessageEvent(
  content = "assistant text",
  overrides: Partial<Record<string, unknown>> = {},
): SessionEventShape {
  return makeEvent("assistant.message", { content, ...ASSISTANT_META, ...overrides });
}

function createFakeSession(id: string) {
  const events = new EventEmitter();
  const off = vi.fn((eventType: string, handler: (event: SessionEventShape) => void) => {
    while (events.listeners(eventType).includes(handler)) {
      events.off(eventType, handler);
    }
  });
  return {
    abort: vi.fn<() => Promise<void>>(async () => undefined),
    disconnect: vi.fn<() => Promise<void>>(async () => undefined),
    emit: (eventType: string, data: Record<string, unknown>) => {
      const { __eventId, ...eventData } = data;
      const event = {
        ...makeEvent(eventType, eventData),
        ...(typeof __eventId === "string" ? { id: __eventId } : {}),
      };
      events.emit(eventType, event);
    },
    id,
    off,
    on: vi.fn((eventType: string, handler: (event: SessionEventShape) => void) => {
      events.on(eventType, handler);
      return () => off(eventType, handler);
    }),
    rpc: {
      remote: { disable: vi.fn(async () => {}) },
      history: {
        cancelBackgroundCompaction: vi.fn(async () => ({ cancelled: true })),
      },
    },
    send: vi.fn<SendFn>(async () => "user-message-id"),
    sendAndWait: vi.fn<SendAndWaitFn>(async () => makeAssistantMessageEvent()),
    sessionId: id,
  };
}

export function makeFakePool(sdk: FakeSdk) {
  return {
    acquire: vi.fn(async (key, _options) => ({
      client: sdk.client as unknown as CopilotClient,
      key,
    })),
    dispose: vi.fn(async () => []),
    release: vi.fn(async () => undefined),
    size: vi.fn(() => 0),
  } satisfies CopilotClientPool;
}

export function makeFakeSdk(options: SessionHook | SessionHooks = {}) {
  const sessions: FakeSession[] = [];
  const sessionHooks =
    typeof options === "function"
      ? { onCreateSession: options, onResumeSession: undefined }
      : options;

  const createSession = vi.fn(async (cfg: SdkConfig) => {
    const session = createFakeSession(`sess-${sessions.length + 1}`);
    await sessionHooks.onCreateSession?.(session, cfg);
    sessions.push(session);
    return session;
  });

  const resumeSession = vi.fn(async (sessionId: string, cfg: SdkConfig) => {
    const session = createFakeSession(sessionId);
    await sessionHooks.onResumeSession?.(session, sessionId, cfg);
    sessions.push(session);
    return session;
  });

  return {
    client: {
      createSession,
      deleteSession: vi.fn(async () => undefined),
      resumeSession,
      stop: vi.fn(async () => []),
    },
    createSession,
    resumeSession,
    sessions,
  };
}
