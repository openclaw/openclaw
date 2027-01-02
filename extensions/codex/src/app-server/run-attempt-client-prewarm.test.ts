import path from "node:path";
import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as threadPrompt from "./thread-prompt.js";

const mocks = vi.hoisted(() => ({
  debug: vi.fn(),
  getLeasedSharedCodexAppServerClient: vi.fn(),
  getSharedCodexAppServerClient: vi.fn(),
  resolveCodexProviderWebSearchSupport: vi.fn(),
  shouldEnableCodexAppServerHostedWebSearchSurface: vi.fn(() => false),
}));

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-runtime")>()),
  embeddedAgentLog: { debug: mocks.debug },
  loadCodexBundleMcpThreadConfig: async () => ({ staticServerNames: [], diagnostics: [] }),
}));

vi.mock("./shared-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared-client.js")>()),
  getLeasedSharedCodexAppServerClient: mocks.getLeasedSharedCodexAppServerClient,
  getSharedCodexAppServerClient: mocks.getSharedCodexAppServerClient,
}));

vi.mock("./auth-binding.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-binding.js")>()),
  prepareCodexAppServerAuthBinding: async ({
    authProfileStore,
  }: {
    authProfileStore: unknown;
  }) => ({
    authProfileStore,
    fingerprint: "auth-fingerprint",
  }),
}));

vi.mock("./auth-bridge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-bridge.js")>()),
  resolveCodexAppServerAuthAccountCacheKey: async () => undefined,
}));

vi.mock("./provider-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./provider-capabilities.js")>()),
  resolveCodexProviderWebSearchSupport: mocks.resolveCodexProviderWebSearchSupport,
}));

vi.mock("./dynamic-tool-build.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dynamic-tool-build.js")>()),
  shouldEnableCodexAppServerHostedWebSearchSurface:
    mocks.shouldEnableCodexAppServerHostedWebSearchSurface,
  shouldEnableCodexAppServerNativeToolSurface: () => false,
}));

const { prepareCodexAttemptRuntime } = await import("./run-attempt-runtime.js");

function createInput(params?: {
  attemptClientFactory?: () => Promise<never>;
  clientFactory?: () => Promise<never>;
  runtimeArtifactRequest?: { expected?: { id: string; fingerprint: string } };
}) {
  const runAbortController = new AbortController();
  return {
    params: {
      authProfileStore: { kind: "test-store" },
      config: { agents: { defaults: { workspace: "/tmp/workspace" } } },
      model: { id: "test-model", provider: "openai", input: ["text"] },
      modelId: "test-model",
      provider: "openai",
    },
    appServer: {
      start: { command: "codex", args: ["app-server"] },
      requestTimeoutMs: 12_345,
    },
    agentDir: "/tmp/openclaw-agent",
    sessionAgentId: "main",
    pluginConfig: { appServer: { enabled: true } },
    startupAuthProfileId: "profile-1",
    startupClientAuthProfileId: "profile-1",
    startupAuthRequirement: "subscription",
    assertCurrent: vi.fn(),
    assertLegacyCurrent: vi.fn(),
    attemptClientFactory: params?.attemptClientFactory ?? mocks.getLeasedSharedCodexAppServerClient,
    options: params?.clientFactory ? { clientFactory: params.clientFactory } : {},
    runAbortController,
    runtimeArtifactRequest: params?.runtimeArtifactRequest,
    mutable: {},
    bindingIdentity: { kind: "session", sessionKey: "test-session" },
    preDynamicStartupStages: { mark: vi.fn() },
  } as unknown as Parameters<typeof prepareCodexAttemptRuntime>[0];
}

describe("Codex attempt client prewarm", () => {
  beforeEach(() => {
    mocks.debug.mockReset();
    mocks.getSharedCodexAppServerClient.mockReset();
    mocks.getSharedCodexAppServerClient.mockResolvedValue({});
    mocks.resolveCodexProviderWebSearchSupport.mockReset();
    mocks.resolveCodexProviderWebSearchSupport.mockResolvedValue("supported");
    mocks.shouldEnableCodexAppServerHostedWebSearchSurface.mockReset();
    mocks.shouldEnableCodexAppServerHostedWebSearchSurface.mockReturnValue(false);
  });

  it.each(
    ["materialized", "pending", "unknown"].flatMap((state) =>
      ["auto", "openclaw/gpt-5"].map((modelProfile) => ({ state, modelProfile })),
    ),
  )(
    "prepares the agent's native profile only for a materialized identity ($state, $modelProfile)",
    async ({ state, modelProfile }) => {
      const input = createInput();
      input.params.agentId = "worker";
      input.params.config = {
        agents: {
          defaults: { workspace: "/tmp/workspace", modelProfile: "openclaw/base" },
          entries: { worker: { modelProfile } },
        },
      };
      input.usesSupervisionConnection = true;
      input.params.disableTools = true;
      input.mutable.startupBinding = {
        threadId: "native-thread",
        cwd: "/tmp/workspace",
        connectionScope: "supervision",
        model: state === "unknown" ? undefined : "gpt-5.4",
        modelProvider: state === "unknown" ? undefined : "openai",
        ...(state === "pending"
          ? { pendingSupervisionBranch: { sourceThreadId: "source-thread" } }
          : {}),
      };
      const prepare = vi.spyOn(threadPrompt, "prepareCodexThreadPrompt");
      try {
        const runtime = await prepareCodexAttemptRuntime(input);
        try {
          if (state === "materialized") {
            expect(prepare).toHaveBeenCalledOnce();
            expect(runtime.preparedRuntimePrompt?.modelProfile?.resolved.context).toMatchObject({
              providerId: "openai",
              canonicalModelId: "gpt-5.4",
              runtime: "codex",
            });
            expect(runtime.preparedRuntimePrompt?.modelProfile?.resolved.profileId).toBe(
              modelProfile === "auto" ? "openclaw/openai-gpt-5" : modelProfile,
            );
            expect(runtime.preparedRuntimePrompt?.modelProfile?.resolved.selection.source).toBe(
              modelProfile === "auto" ? "class" : "agent-explicit",
            );
            expect(runtime.runtimeParams.provider).toBe("codex");
            expect(runtime.runtimeParams.agentId).toBe("worker");
          } else {
            expect(prepare).not.toHaveBeenCalled();
            expect(runtime.preparedRuntimePrompt).toBeUndefined();
          }
        } finally {
          runtime.nativeExecutionPolicy.release();
        }
      } finally {
        prepare.mockRestore();
      }
    },
  );

  it("scopes guest acquisition to the turn without leaving an unleased prewarm", async () => {
    await withTempDir("openclaw-codex-prewarm-", async (dir) => {
      const input = createInput();
      input.params.bootstrapContextMode = "none";
      input.params.sessionId = "guest";
      input.params.sessionTarget = {
        agentId: "main",
        sessionKey: "guest",
        sessionId: input.params.sessionId,
        storePath: path.join(dir, "sessions.json"),
      };
      input.params.runId = "turn";
      input.appServer.start.transport = "stdio";
      const runtime = await prepareCodexAttemptRuntime(input);
      try {
        expect(runtime.clientOptions.privateWorkspaceScope).toEqual([
          "no-bootstrap",
          "guest",
          "turn",
        ]);
        expect(mocks.getSharedCodexAppServerClient).not.toHaveBeenCalled();
      } finally {
        runtime.nativeExecutionPolicy.release();
      }
    });
  });

  it.each(["user", "proxy", "remote", "custom"] as const)(
    "refuses %s startup before prewarm when a private home cannot be guaranteed",
    async (mode) => {
      const input = createInput(mode === "custom" ? { attemptClientFactory: vi.fn() } : {});
      input.params.bootstrapContextMode = "none";
      input.appServer.start.transport = "stdio";
      if (mode === "user") {
        input.appServer.start.homeScope = "user";
      } else if (mode === "proxy") {
        input.appServer.start.args.push("proxy");
      } else if (mode === "remote") {
        input.appServer.remoteWorkspaceRoot = "/remote";
      }
      const preparation = prepareCodexAttemptRuntime(input);
      await expect(preparation).rejects.toBeInstanceOf(AgentHarnessPreflightError);
      await expect(preparation).rejects.toThrow("private, agent-managed");
      expect(mocks.getSharedCodexAppServerClient).not.toHaveBeenCalled();
    },
  );

  it("starts the shared client before the attempt needs its lease", async () => {
    const input = createInput();

    await prepareCodexAttemptRuntime(input);

    expect(mocks.getSharedCodexAppServerClient).toHaveBeenCalledWith({
      assertCurrent: input.assertLegacyCurrent,
      startOptions: { command: "codex", args: ["app-server"] },
      pluginConfig: { appServer: { enabled: true } },
      authProfileId: "profile-1",
      authRequirement: "subscription",
      authProfileStore: { kind: "test-store" },
      authBindingFingerprint: "auth-fingerprint",
      agentDir: "/tmp/openclaw-agent",
      config: { agents: { defaults: { workspace: "/tmp/workspace" } } },
      timeoutMs: 12_345,
      abandonSignal: input.runAbortController.signal,
    });
  });

  it.each([
    ["a custom client factory", { clientFactory: async () => await new Promise<never>(() => {}) }],
    [
      "an alternate attempt client factory",
      { attemptClientFactory: async () => await new Promise<never>(() => {}) },
    ],
    ["runtime artifact capture", { runtimeArtifactRequest: {} }],
  ])("skips %s", async (_label, options) => {
    await prepareCodexAttemptRuntime(createInput(options));

    expect(mocks.getSharedCodexAppServerClient).not.toHaveBeenCalled();
  });

  it("leaves failures for the canonical startup path", async () => {
    const error = new Error("cold start failed");
    mocks.getSharedCodexAppServerClient.mockRejectedValue(error);

    await prepareCodexAttemptRuntime(createInput());
    await vi.waitFor(() => {
      expect(mocks.debug).toHaveBeenCalledWith("codex app-server client prewarm failed", { error });
    });
  });

  it("probes provider web search support when hosted search stays enabled without native local tools", async () => {
    mocks.shouldEnableCodexAppServerHostedWebSearchSurface.mockReturnValue(true);
    const input = createInput();
    input.params.authProfileStore = { version: 1, profiles: {} };
    const runtime = await prepareCodexAttemptRuntime(input);
    try {
      expect(runtime.nativeToolSurfaceEnabled).toBe(false);
      expect(runtime.hostedWebSearchSurfaceEnabled).toBe(true);
      expect(runtime.nativeProviderWebSearchSupport).toBe("supported");
      expect(mocks.resolveCodexProviderWebSearchSupport).toHaveBeenCalledOnce();
    } finally {
      runtime.nativeExecutionPolicy.release();
    }
  });
});
