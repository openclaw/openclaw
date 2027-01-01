import fs from "node:fs/promises";
import path from "node:path";
import { createAssistantMessageEventStream, type Context } from "openclaw/plugin-sdk/llm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { InternalHookEvent } from "../../hooks/internal-hooks.js";
import { hasOpenClawAgentDatabaseAsyncResources } from "../../state/openclaw-agent-db-resources.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { CHECKPOINT_SECTIONS } from "../sessions/compaction/checkpoint.js";
import { SessionManager } from "../sessions/index.js";
import {
  buildEmbeddedRunnerAssistant,
  createEmbeddedAgentRunnerOpenAiConfig,
  createMockUsage,
  createResolvedEmbeddedRunnerModel,
  immediateEnqueue,
  makeEmbeddedRunnerAttempt,
} from "../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import {
  installEmbeddedRunnerBaseE2eMocks,
  installEmbeddedRunnerFastRunE2eMocks,
} from "../test-helpers/embedded-agent-runner-e2e-mocks.js";
import { withTestAdmission } from "./run-orchestrator.test-support.js";
import type { EmbeddedRunAttemptParams, EmbeddedRunAttemptResult } from "./run/types.js";

const TEST_CONTEXT_WINDOW = 200_000;
const tempRoots = createTempDirTracker();
const runAttempt = vi.fn<(params: EmbeddedRunAttemptParams) => Promise<EmbeddedRunAttemptResult>>();
const summaryStream = vi.fn();
const assistant = (text: string) =>
  buildEmbeddedRunnerAssistant({ content: [{ type: "text", text }] });
const verified = { payloads: [{ text: "Blue Heron." }] };

type ProductionRun = typeof import("./run.js").runEmbeddedAgent;
let runEmbeddedAgent: ProductionRun;
type CompactionHookMock = Mock<(...args: unknown[]) => Promise<void>>;
let beforeHook: CompactionHookMock;
let afterHook: CompactionHookMock;
let postEffects: ReturnType<typeof vi.spyOn>;
let internalActions: string[];
let internalListener: ((event: InternalHookEvent) => void) | undefined;

beforeAll(async () => {
  installEmbeddedRunnerBaseE2eMocks();
  installEmbeddedRunnerFastRunE2eMocks({ runEmbeddedAttempt: runAttempt });
  vi.doUnmock("../runtime-plan/build.js");
  vi.doUnmock("../../plugins/provider-runtime.js");
  vi.doUnmock("../../plugins/provider-hook-runtime.js");
  // mock-isolation: a no-op models-config keeps the recovery proof from reading or writing a real models.json.
  vi.doMock("../models-config.js", () => ({ ensureOpenClawModelsJson: vi.fn() }));
  // mock-isolation: a synthetic in-memory auth storage and model registry keep the proof off operator credentials.
  vi.doMock("./model.js", async () => {
    const { AuthStorage, ModelRegistry } = await import("../sessions/index.js");
    return {
      resolveModelAsync: async (provider: string, modelId: string) => {
        const fixture = createResolvedEmbeddedRunnerModel(provider, modelId);
        const resolved = {
          ...fixture,
          model: { ...fixture.model, contextWindow: TEST_CONTEXT_WINDOW },
        };
        const authStorage = AuthStorage.inMemory();
        authStorage.setRuntimeApiKey(provider, "synthetic-compaction-key");
        const modelRegistry = ModelRegistry.inMemory(authStorage);
        return { ...resolved, authStorage, modelRegistry };
      },
    };
  });
  const { runEmbeddedAgent: run } = await import("./run.js");
  const { prepareSystemAgentRunAdmission } = await import("../admitted-run-context.js");
  runEmbeddedAgent = withTestAdmission(
    run,
    prepareSystemAgentRunAdmission,
    "recovery-owned-compaction-test",
  );
});

beforeEach(async () => {
  runAttempt.mockReset();
  summaryStream.mockReset();
  const providerRuntime = await import("../../plugins/provider-runtime.js");
  vi.spyOn(providerRuntime, "resolveProviderStreamFn").mockReturnValue(summaryStream);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("Unexpected network request in recovery-owned compaction proof");
  });

  beforeHook = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});
  afterHook = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});
  const { createHookRunnerWithRegistry } = await import("../../plugins/hooks.test-fixtures.js");
  const { runner } = createHookRunnerWithRegistry([
    { hookName: "before_compaction", handler: beforeHook },
    { hookName: "after_compaction", handler: afterHook },
  ]);
  const hookRunnerGlobal = await import("../../plugins/hook-runner-global.js");
  vi.mocked(hookRunnerGlobal.getGlobalHookRunner).mockReturnValue(runner);

  const compactionHooks = await import("./compaction-hooks.js");
  postEffects = vi.spyOn(compactionHooks, "runPostCompactionSideEffects");
  postEffects.mockClear();

  internalActions = [];
  internalListener = (event) => {
    if (event.type === "session" && event.action.startsWith("compact:")) {
      internalActions.push(event.action);
    }
  };
  const internalHooks = await import("../../hooks/internal-hooks.js");
  internalHooks.registerInternalHook("session", internalListener);
});

async function closeAgentDatabases() {
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
}

afterEach(async () => {
  if (internalListener) {
    const internalHooks = await import("../../hooks/internal-hooks.js");
    internalHooks.unregisterInternalHook("session", internalListener);
    internalListener = undefined;
  }
  await closeAgentDatabases();
  for (const root of tempRoots.dirs) {
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: path.join(root, "final") }),
    );
  }
  closeOpenClawStateDatabaseForTest();
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  expect(
    hasOpenClawAgentDatabaseAsyncResources(),
    "fixture workers must settle before root deletion",
  ).toBe(false);
  tempRoots.cleanup();
});

afterAll(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

let runSequence = 0;

async function createRun() {
  const agentId = "research";
  const sequence = ++runSequence;
  const root = tempRoots.make("openclaw-recovery-owned-compaction-");
  const stateDir = path.join(root, "final");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const agentDir = path.join(root, "staged", "agents", agentId, "agent");
  const workspaceDir = path.join(root, "workspace");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  const config = createEmbeddedAgentRunnerOpenAiConfig(["mock-1", "mock-2"]);
  for (const model of config.models?.providers?.openai?.models ?? []) {
    model.contextWindow = TEST_CONTEXT_WINDOW;
  }
  config.agents = {
    ownership: "explicit",
    entries: { main: {}, research: {} },
    defaults: {
      model: { primary: "openai/mock-1", fallbacks: ["openai/mock-2"] },
      compaction: { keepRecentTokens: 1 },
    },
  };
  setRuntimeConfigSnapshot(config);
  const sessionId = `recovery-owned-compaction-${sequence}`;
  const sessionKey = `agent:${agentId}:recovery:owned-compaction:${sequence}`;
  const scope = {
    agentId,
    sessionKey,
    storePath: resolveSessionStorePathCore(config.session?.store, { agentId }),
  };
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: 1 });
  const sessionTarget = { ...scope, sessionId };
  const sessionManager = await SessionManager.openAsync(sessionTarget, workspaceDir);
  await sessionManager.appendMessageAsync(makeUserMessage("Remember the memory-only project.", 1));
  await sessionManager.appendMessageAsync(assistant("The project is called Blue Heron."));
  await sessionManager.appendMessageAsync(makeUserMessage("What is the project called?", 3));
  const params = {
    agentId,
    agentDir,
    workspaceDir,
    config,
    sessionId,
    sessionKey,
    sessionPersistence: "durable" as const,
    sessionTarget,
    prompt: "Reply briefly.",
    provider: "openai",
    model: "mock-1",
    timeoutMs: 240_000,
    runId: `recovery-owned-compaction-${sequence}`,
    enqueue: immediateEnqueue,
  };
  return params;
}

function workingSummaryStream() {
  summaryStream.mockImplementation(async (_model: unknown, context: Context) => {
    expect(JSON.stringify(context.messages)).toContain("Blue Heron");
    const stream = createAssistantMessageEventStream();
    stream.push({
      type: "done",
      reason: "stop",
      message: assistant(
        CHECKPOINT_SECTIONS.map(
          (section) =>
            `## ${section}\n${section === "Done" ? "The memory-only project is Blue Heron." : "(none)"}`,
        ).join("\n"),
      ),
    });
    stream.end();
    return stream;
  });
}

describe("owning context engine recovery compaction", () => {
  it.each(["overflow", "rejected history", "failure after commit"] as const)(
    "emits one hook pair, internal events and one refresh for %s",
    async (outcome) => {
      const params = await createRun();
      workingSummaryStream();
      const registry = await import("../../context-engine/registry.js");
      const { delegateCompactionToRuntime } = await import("../../context-engine/delegate.js");
      const engines = await registry.resolveLogicalTurnContextEngines(params.config);
      const compact = vi.fn(async (input: Parameters<typeof delegateCompactionToRuntime>[0]) => {
        const result = await delegateCompactionToRuntime(input);
        if (outcome === "failure after commit") {
          throw new Error("engine failed after committing compaction");
        }
        return result;
      });
      engines.configured.engine.info.ownsCompaction = true;
      engines.configured.engine.compact = compact;
      vi.mocked(registry.resolveLogicalTurnContextEngines).mockResolvedValueOnce(engines);
      runAttempt
        .mockImplementationOnce(async (attempt) =>
          makeEmbeddedRunnerAttempt({
            sessionIdUsed: attempt.sessionId,
            ...(outcome === "rejected history"
              ? {
                  lastAssistant: buildEmbeddedRunnerAssistant({
                    stopReason: "error",
                    errorMessage:
                      "400 messages.1.content.0.tool_result: all content must be type `text` if `is_error` is true",
                    rejectedEarlierItem: "messages.1",
                  }),
                }
              : {
                  terminal: {
                    kind: "failed" as const,
                    source: "prompt" as const,
                    error: new Error("context overflow"),
                  },
                  attemptUsage: { input: 150_000, total: 150_000 },
                  lastAssistant: buildEmbeddedRunnerAssistant({
                    usage: createMockUsage(150_000, 0),
                  }),
                }),
          }),
        )
        .mockImplementationOnce(async (attempt) =>
          makeEmbeddedRunnerAttempt({
            sessionIdUsed: attempt.sessionId,
            assistantTexts: ["Blue Heron."],
            lastAssistant: assistant("Blue Heron."),
          }),
        );
      await expect(runEmbeddedAgent(params)).resolves.toMatchObject(verified);
      expect(compact).toHaveBeenCalledOnce();
      expect(summaryStream).toHaveBeenCalledOnce();
      expect(runAttempt).toHaveBeenCalledTimes(2);
      expect(beforeHook).toHaveBeenCalledOnce();
      expect(afterHook).toHaveBeenCalledOnce();
      expect(postEffects).toHaveBeenCalledOnce();
      expect(internalActions).toEqual(["compact:before", "compact:after"]);
    },
    240_000,
  );
});
