// Authorized prompt enrichment runs after the CLI session continuity decision and reports it.
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type {
  CliBackendExecute,
  CliBackendLiveSessionHandle,
} from "../../plugins/cli-backend.types.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
} from "../admitted-run-context.js";
import {
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  saveAuthProfileStore,
} from "../auth-profiles/store-runtime.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  buildDefaultTestCliBackend,
  createCliRunnerPrepareFixture,
} from "../cli-runner.test-helpers.js";
import { hashCliSessionText } from "../cli-session.js";
import {
  createCliLiveSessionCapability,
  getCliLiveSessionGeneration,
} from "./cli-live-session-registry.js";
import {
  createJsonlStdinBackendConfig,
  setRawCliBackendForPrepareTest,
} from "./prepare-mcp.test-support.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";

vi.mock("../../plugins/hook-runner-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/hook-runner-global.js")>()),
  getGlobalHookRunner: vi.fn(() => null),
}));
vi.mock("../../infra/host-memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/host-memory.js")>()),
  readHostFreeMemoryBytes: () => 8 * 1024 ** 3,
}));

let fixture: ReturnType<typeof createCliRunnerPrepareFixture>;

beforeEach(() => {
  const backend = buildDefaultTestCliBackend();
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [
      backend,
      { ...backend, id: "claude-cli", pluginId: "anthropic" },
    ],
  });
  setCliRunnerPrepareTestDeps({
    isWorkspaceBootstrapPending: async () => false,
    makeBootstrapWarn: () => () => undefined,
    resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
    getActiveMcpLoopbackRuntime: () => undefined,
    resolveOpenClawReferencePaths: async () => ({ docsPath: null, sourcePath: null }),
    prepareClaudeCliSkillsPlugin: async () => ({ args: [], cleanup: async () => {} }),
    getCliLiveSessionGeneration: () => undefined,
    loadManifestModelCatalog: () => [],
  });
  fixture = createCliRunnerPrepareFixture((params) => {
    setRuntimeConfigSnapshot(params.config ?? {});
    return prepareCliRunContext({ skillsSnapshot: { prompt: "", skills: [] }, ...params });
  });
});

afterEach(async () => {
  await fixture.cleanup();
  clearRuntimeConfigSnapshot();
  resetCliRunnerPrepareTestDeps();
  cliBackendsTesting.resetDepsForTest();
  vi.mocked(getGlobalHookRunner).mockReset();
});

function installAuthorizedHook(prependContext: string) {
  const hookRunner = {
    hasHooks: vi.fn((hookName: string) => hookName === "before_prompt_build"),
    runBeforePromptBuild: vi.fn(async () => undefined),
    runAuthorizedPromptBuild: vi.fn(async () => ({ prependContext })),
  };
  vi.mocked(getGlobalHookRunner).mockReturnValue(hookRunner as never);
  return hookRunner;
}

function prepareAuthorized(params: Parameters<typeof fixture.prepare>[0] = {}) {
  const preparedRunAdmission = prepareAgentRunAdmission({
    cfg: {},
    operationalRunInstance: createOperationalRunInstanceRef("run-test"),
    facts: {
      runId: "run-test",
      agentId: "main",
      ingress: { kind: "system", boundary: "test", state: "present" },
    },
  });
  return fixture
    .prepare({ ...params, toolAuthorityFingerprint: "turn-authority", preparedRunAdmission })
    .then(async (context) => {
      await context.preparedBackend.cleanup?.();
      return context;
    })
    .finally(preparedRunAdmission.close);
}

it("applies turn-authorized prompt enrichment after CLI tool preparation", async () => {
  const hookRunner = installAuthorizedHook("authorized memory context");

  const context = await prepareAuthorized();

  expect(context.params.prompt).toMatch(
    /^authorized memory context\n\nlatest ask\n\nThis turn has no current conversation\./,
  );
  expect(context.params.transcriptPrompt).toBe("latest ask");
  expect(hookRunner.runAuthorizedPromptBuild).toHaveBeenCalledWith(
    expect.objectContaining({
      prompt: "latest ask",
      continuity: { state: "fresh", history: "none" },
    }),
    expect.any(Object),
    {
      toolAuthorityFingerprint: "turn-authority",
      activeToolNames: [],
      assertHostActive: expect.any(Function),
    },
  );
});

it.each([
  { hasOrphan: true, continuity: { state: "invalidated", invalidatedReason: "orphaned-tool-use" } },
  { hasOrphan: false, continuity: { state: "resumed" } },
])(
  "reports the final session continuity to authorized prompt enrichment: $continuity.state",
  async ({ hasOrphan, continuity }) => {
    setCliRunnerPrepareTestDeps({
      claudeCliSessionTranscriptHasContent: vi.fn(async () => true),
      claudeCliSessionTranscriptHasOrphanedToolUse: vi.fn(async () => hasOrphan),
    });
    const hookRunner = installAuthorizedHook("restored context");

    const context = await prepareAuthorized({
      sessionKey: "agent:main:telegram:direct:peer",
      prompt: "follow-up",
      provider: "claude-cli",
      model: "opus",
      cliSessionBinding: {
        sessionId: "claude-sid",
        cwdHash: hashCliSessionText(fixture.session.dir),
      },
      cliSessionId: "claude-sid",
    });

    expect(context.reusableCliSession.mode).toBe(hasOrphan ? "invalidate" : "reuse");
    expect(hookRunner.runAuthorizedPromptBuild).toHaveBeenCalledOnce();
    expect(hookRunner.runAuthorizedPromptBuild).toHaveBeenCalledWith(
      expect.objectContaining({ continuity: { ...continuity, history: "none" } }),
      expect.any(Object),
      expect.any(Object),
    );
    // The enrichment reaches the same prepared request that starts the replacement session.
    expect(context.params.prompt).toMatch(/^restored context\n\n/);
  },
);

it("renders one system prompt for every turn source of a conversation", async () => {
  const conversation = {
    sessionKey: "agent:main:telegram:direct:1222",
    sessionEntry: {
      sessionId: "session-test",
      updatedAt: 1,
      chatType: "direct" as const,
      delivery: normalizeSessionDeliveryState({
        context: { channel: "telegram", to: "1222", accountId: "default" },
        origin: { provider: "telegram", surface: "telegram", chatType: "direct" },
      }),
    },
  };
  const user = await prepareAuthorized({
    ...conversation,
    messageChannel: "telegram",
    messageProvider: "telegram",
    agentAccountId: "default",
  });
  // sessions_send turns run on the internal channel with no route of their own.
  const peer = await prepareAuthorized({
    ...conversation,
    messageChannel: "webchat",
    messageProvider: "webchat",
    inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
  });

  expect(user.systemPrompt).toContain("channel=telegram");
  expect(peer.systemPrompt).toBe(user.systemPrompt);
});

it.each(["changed", "missing"] as const)(
  "keeps the saved login usable when the prepared CLI process is %s and history cannot be replayed",
  async (invalidation) => {
    const execute: CliBackendExecute = async function* (execution) {
      execution.liveSession?.current();
      yield { type: "result", subtype: "success", is_error: false, result: "unexpected" };
    };
    setRawCliBackendForPrepareTest({
      id: "claude-cli",
      pluginId: "anthropic",
      modelProvider: "anthropic",
      config: {
        ...createJsonlStdinBackendConfig(process.execPath),
        resumeArgs: ["--resume", "{sessionId}"],
        liveSession: "claude-stdio",
      },
      prepareExecution: async () => ({ execute }),
    });
    setCliRunnerPrepareTestDeps({
      claudeCliSessionTranscriptHasContent: async () => false,
      getCliLiveSessionGeneration,
    });
    const agentDir = path.join(fixture.session.dir, "agents", "main", "agent");
    const authProfileId = "anthropic:fixture";
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          [authProfileId]: { type: "token", provider: "anthropic", token: "synthetic-fixture" },
        },
      },
      agentDir,
    );
    const turn = {
      provider: "claude-cli",
      model: "opus",
      sessionKey: fixture.session.sessionTarget.sessionKey,
      agentDir,
      authProfileId,
    };
    const warm = await fixture.prepare(turn);
    const capability = createCliLiveSessionCapability({
      context: warm,
      argv: ["--print"],
      env: {},
      beginCapture: () => {},
      abortSignal: new AbortController().signal,
    });
    const handle: CliBackendLiveSessionHandle = {
      generation: "warm-generation",
      fingerprint: capability.fingerprint,
      isIdle: () => true,
      close: () => capability.remove(handle),
      waitForExit: async () => {},
    };
    capability.register(handle);
    try {
      const resumed = await fixture.prepare({
        ...turn,
        cliSessionId: "native-session",
        extraSystemPrompt: "Run the scheduled heartbeat.",
      });
      expect(resumed.requiredClaudeLiveSessionGeneration).toBe(handle.generation);
      expect(resumed.openClawHistoryPrompt).toBeUndefined();
      if (invalidation === "missing") {
        handle.close("restart");
      }
      const { runPreparedCliAgent } = await import("../cli-runner.js");
      await expect(runPreparedCliAgent(resumed)).rejects.toMatchObject({
        reason: "session_expired",
        code: `cli_live_session_${invalidation}`,
      });
      const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(resumed.agentDir);
      expect(store.usageStats?.[authProfileId]?.cooldownUntil).toBeUndefined();
    } finally {
      handle.close("restart");
      await warm.preparedBackend.cleanup?.();
    }
  },
);
