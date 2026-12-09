import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { testing as cliBackendsTesting } from "../agents/cli-backends.test-support.js";
import { prepareCliRunModelAuthority } from "../agents/cli-runner/run-admission.js";
import type { RunCliAgentParams } from "../agents/cli-runner/types.js";
import { resolveBundledStaticCatalogModel } from "../agents/embedded-agent-runner/model.static-catalog.js";
import type { RunEmbeddedAgentInternalParams } from "../agents/embedded-agent-runner/run/internal-params.js";
import { ProviderAuthError } from "../agents/model-auth-runtime-shared.js";
import { createModelRuntimeChoiceOwnerFixture } from "../agents/model-runtime-choice.test-support.js";
import { prepareOperatorModelPolicy } from "../agents/operator-model-policy.js";
import * as preparedCatalog from "../agents/prepared-model-catalog.js";
import "../agents/model-fallback-runner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as attachmentProcessor from "../media/attachment-processor.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { sessionCompanionHandlers } from "./session-companion-rpc.js";
import { createSessionCompanion } from "./session-companion.js";
import { sharingPolicyClient } from "./session-sharing.test-utils.js";

const runEmbeddedAgent = vi.hoisted(() =>
  vi.fn<(params: RunEmbeddedAgentInternalParams) => Promise<ReturnType<typeof completion>>>(),
);

const resolveModelAsync = vi.hoisted(() => vi.fn());
const resolveApiKeyForProviderCore = vi.hoisted(() => vi.fn());
const resolveSelection = vi.hoisted(() =>
  vi.fn(
    (_params: { modelRef?: string }) =>
      ({ provider: "test", modelId: "model-a" }) as { provider: string; modelId: string },
  ),
);
const { prepareCliRunContext, executePreparedCliRun } = vi.hoisted(() => ({
  prepareCliRunContext: vi.fn(async (params: RunCliAgentParams) => ({
    params,
    preparedBackend: {},
  })),
  executePreparedCliRun: vi.fn(async () => ({ text: "The session is fixing a bug." })),
}));

const { appendMessage, admitWrite, removeSession } = vi.hoisted(() => ({
  appendMessage: vi.fn<(message: unknown) => Promise<string | undefined>>(),
  admitWrite: vi.fn<(manager: unknown, write: () => void | Promise<void>) => Promise<void>>(),
  removeSession:
    vi.fn<
      (typeof import("../agents/internal-session-effects.js"))["removeInternalSessionEffectsSession"]
    >(),
}));

const preparedTarget = {
  agentId: "main",
  sessionId: "companion-run",
  sessionKey: "agent:main:internal:companion-run",
  storePath: "/synthetic/companion/openclaw-agent.sqlite",
  sessionEntry: {
    sessionId: "companion-run",
    updatedAt: 0,
    lifecycleRevision: "companion-lifecycle",
    activeWriterRunId: undefined,
  },
};

vi.mock("../agents/embedded-agent.js", () => ({ runEmbeddedAgent }));
vi.mock("../agents/embedded-agent-runner/model.js", () => ({ resolveModelAsync }));
vi.mock("../agents/sessions/session-manager-write-admission.js", () => ({
  withSessionManagerWrite: admitWrite,
}));
vi.mock("../agents/internal-session-effects.js", () => ({
  prepareInternalSessionEffectsSession: async () => preparedTarget,
  removeInternalSessionEffectsSession: removeSession,
}));
vi.mock("../agents/sessions/index.js", () => ({
  SessionManager: {
    openAsync: async () => ({
      appendMessageAsync: appendMessage,
      getSessionTarget: () => preparedTarget,
    }),
  },
}));
// mock-isolation: Keep synthetic companion selection independent of installed providers and auth state.
vi.mock("../agents/simple-completion-selection.js", () => ({
  resolveSimpleCompletionSelectionForAgent: resolveSelection,
}));
vi.mock("../agents/cli-runner/prepare.runtime.js", () => ({ prepareCliRunContext }));
vi.mock("../agents/cli-runner/execute.runtime.js", () => ({ executePreparedCliRun }));
vi.mock("../agents/model-auth-provider.js", () => ({ resolveApiKeyForProviderCore }));

function createCompanion(
  cfg: OpenClawConfig = { agents: { defaults: { utilityModel: "test/model-a" } } },
) {
  const companion = createSessionCompanion({
    scheduler: createTestGatewayScheduler(),
    getConfig: () => cfg,
    contextReader: {
      currentSessionId: async () => "session-1",
      read: async () => ({
        kind: "ready",
        context: { empty: true, messages: [], sessionId: "session-1" },
      }),
    },
    sessionObserver: { getCompanionSnapshotAsync: async () => ({ agentId: "main", notes: [] }) },
  });
  onTestFinished(() => companion.dispose());
  return Object.assign(companion, {
    rpc: (params: Record<string, unknown>, getCommittedRuntimeConfig?: () => OpenClawConfig) =>
      invokeAsk(companion, params, "conn-1", cfg, getCommittedRuntimeConfig),
  });
}

function config(defaults: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>) {
  return { agents: { defaults } } satisfies OpenClawConfig;
}
const utilityConfig = (
  models?: NonNullable<NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["models"]>,
) =>
  config({
    model: "test/main",
    utilityModel: { primary: "test/model-a", fallbacks: ["test/model-b"] },
    ...(models ? { models } : {}),
  });
function resolveConfiguredModel() {
  resolveSelection.mockImplementation(({ modelRef }) => ({
    provider: "test",
    modelId: modelRef?.split("/")[1] ?? "model-a",
  }));
}
function expectRpcError(respond: ReturnType<typeof vi.fn>, error: Record<string, unknown>) {
  expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining(error));
}

const imageBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=";
const imageRequest = (question = "What does this show?", content = imageBase64) => ({
  question,
  attachments: [{ mimeType: "image/png", content }],
});

const completion = (text = "The session is reading a file.") => ({
  meta: { durationMs: 1, finalAssistantVisibleText: text },
});

const question = {
  agentId: "main",
  sessionKey: "agent:main:main",
  question: "What is it doing?",
  connId: "conn-1",
  ownerId: "shared",
};

function expectAnswer(respond: ReturnType<typeof vi.fn>, answer: unknown = expect.any(String)) {
  expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ answer }));
}
function expectRun(params: Partial<RunEmbeddedAgentInternalParams>) {
  expect(runEmbeddedAgent).toHaveBeenCalledWith(expect.objectContaining(params));
}
function expectDirectAnswer(
  pending: ReturnType<ReturnType<typeof createCompanion>["ask"]>,
  answer = "The session is reading a file.",
) {
  return expect(pending).resolves.toMatchObject({ answer });
}
function expectExchange(
  companion: ReturnType<typeof createCompanion>,
  text: string,
  answer: unknown,
) {
  expect(companion.state(question).exchanges).toEqual([
    { question: text, answer, ts: expect.any(Number) },
  ]);
}
function queueSeed() {
  const queued = createDeferredCore();
  const resume = createDeferredCore();
  admitWrite.mockImplementationOnce(async (_manager, write) => {
    queued.resolve();
    await resume.promise;
    await write();
  });
  return { queued, resume };
}

function operatorFor(cfg: OpenClawConfig, allow: string[], deny?: string[]) {
  return createTestOperatorAuthority({
    profileId: "companion-reader",
    scopes: ["operator.read"],
    modelPolicy: prepareOperatorModelPolicy({
      cfg,
      policy: { sourceAgent: "main", allow, ...(deny ? { deny } : {}) },
      manifestPlugins: [],
    }),
  });
}

function useClaudeCli() {
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [
      {
        id: "claude-cli",
        modelProvider: "anthropic",
        pluginId: "anthropic",
        config: { command: "claude" },
      },
    ],
  });
  onTestFinished(() => cliBackendsTesting.resetDepsForTest());
}

async function invokeAsk(
  companion: ReturnType<typeof createSessionCompanion>,
  params: Record<string, unknown>,
  connId: string,
  cfg: OpenClawConfig = {},
  getCommittedRuntimeConfig?: () => OpenClawConfig,
) {
  const respond = vi.fn();
  await sessionCompanionHandlers["sessions.companion.ask"]!({
    params: { sessionKey: question.sessionKey, ...params },
    client: { ...sharingPolicyClient({ scopes: [] }), connId },
    context: {
      sessionCompanion: companion,
      getRuntimeConfig: () => cfg,
      getCommittedRuntimeConfig,
      loadGatewayModelCatalog: async () => [],
    },
    respond,
  } as never);
  return respond;
}

describe("session companion embedded invocation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveSelection.mockReset().mockReturnValue({ provider: "test", modelId: "model-a" });
    executePreparedCliRun.mockReset().mockResolvedValue({ text: "The session is fixing a bug." });
    resolveApiKeyForProviderCore
      .mockReset()
      .mockRejectedValue(
        new ProviderAuthError("missing-provider-auth", "anthropic", "No API key found"),
      );
    resolveModelAsync.mockReset().mockResolvedValue({ model: { input: ["text", "image"] } });
    appendMessage.mockReset().mockResolvedValue("seed-entry");
    admitWrite.mockReset().mockImplementation(async (_manager, write) => write());
    removeSession.mockResolvedValue(undefined);
    runEmbeddedAgent.mockReset().mockResolvedValue(completion("The session is reading a file."));
  });

  it.each(["auto", "disabled", "no-primary", "role-denied"] as const)(
    "answers a local-primary Side chat question with %s routing",
    async (routing) => {
      const cfg = config({
        ...(routing !== "no-primary" ? { model: "ollama/qwen3:8b" } : {}),
        ...(routing === "disabled" ? { utilityModel: "" } : {}),
      });
      const { resolveSimpleCompletionSelectionForAgent } = await vi.importActual<
        typeof import("../agents/simple-completion-selection.js")
      >("../agents/simple-completion-selection.js");
      resolveSelection.mockImplementation((params) => {
        const selection = resolveSimpleCompletionSelectionForAgent({
          ...params,
          cfg,
          agentId: "main",
        });
        if (!selection) {
          throw new Error("Expected the configured local model to resolve");
        }
        return selection;
      });
      const companion = createCompanion(cfg);
      const pending = companion.ask({
        ...question,
        ...(routing === "role-denied"
          ? { operatorAuthority: operatorFor(cfg, ["ollama/*"], ["ollama/*"]) }
          : {}),
      });
      if (routing === "auto") {
        await expectDirectAnswer(pending);
        expectRun({ provider: "ollama", model: "qwen3:8b" });
        expect(runEmbeddedAgent).toHaveBeenCalledOnce();
        expect(companion.state(question).defaultModel).toBe("ollama/qwen3:8b");
      } else {
        await expect(pending).rejects.toMatchObject(
          routing === "role-denied"
            ? { reason: "unavailable" }
            : {
                reason: "utility-model-unavailable",
                message:
                  "No model is available for Side chat. Set agents.defaults.utilityModel or choose a model in the Side chat model picker.",
              },
        );
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
        expect(executePreparedCliRun).not.toHaveBeenCalled();
      }
    },
  );

  it("does not retry a utility model Auto ruled out when the session primary fails", async () => {
    const cfg = config({ model: "test/local", utilityModel: { fallbacks: ["test/unlisted"] } });
    using published = vi.spyOn(preparedCatalog, "getPublishedPreparedModelCatalogOwnerSnapshot");
    published.mockReturnValue(
      createModelRuntimeChoiceOwnerFixture(cfg, () => true, {
        modelCatalog: {
          entries: [{ provider: "test", id: "local", name: "Local" }],
          routeVariants: [],
        },
      }),
    );
    resolveConfiguredModel();
    runEmbeddedAgent.mockRejectedValueOnce(
      Object.assign(new Error("Service unavailable"), { status: 503 }),
    );
    await expect(createCompanion(cfg).ask(question)).rejects.toMatchObject({
      reason: "unavailable",
    });
    expect(runEmbeddedAgent.mock.calls.map(([params]) => params.model)).toEqual(["local"]);
  });

  it.each(["denied-primary", "embedded-cleanup", "cli-cleanup"] as const)(
    "preserves or recovers the utility answer across %s failure",
    async (runtime) => {
      const isCli = runtime === "cli-cleanup";
      const cleanupFails = runtime === "embedded-cleanup" || runtime === "cli-cleanup";
      const primary = isCli
        ? { provider: "anthropic", modelId: "claude-haiku-4-5" }
        : { provider: "test", modelId: "model-a" };
      const cfg = config({
        model: { primary: "test/main", fallbacks: ["test/main-backup"] },
        utilityModel: {
          primary: `${primary.provider}/${primary.modelId}`,
          fallbacks: ["test/model-b"],
        },
        ...(isCli
          ? {
              models: { "anthropic/claude-haiku-4-5": { agentRuntime: { id: "claude-cli" } } },
            }
          : {}),
      });
      resolveSelection.mockImplementation(({ modelRef }) =>
        modelRef === "test/model-b" ? { provider: "test", modelId: "model-b" } : primary,
      );
      const cleanup = vi.fn(async () => {
        throw new Error("Synthetic cleanup failure");
      });
      if (isCli) {
        useClaudeCli();
        prepareCliRunContext.mockImplementationOnce(async (params) => ({
          params,
          preparedBackend: { cleanup },
        }));
      } else if (runtime === "embedded-cleanup") {
        removeSession.mockImplementationOnce(cleanup);
        runEmbeddedAgent.mockResolvedValueOnce({
          meta: { durationMs: 1, finalAssistantVisibleText: "The original answer is preserved." },
        });
      }
      const operatorAuthority =
        runtime === "denied-primary" ? operatorFor(cfg, ["test/*"], ["test/model-a"]) : undefined;
      const companion = createCompanion(cfg);
      const answer =
        runtime === "cli-cleanup"
          ? "The session is fixing a bug."
          : runtime === "embedded-cleanup"
            ? "The original answer is preserved."
            : "The session is reading a file.";
      await expectDirectAnswer(companion.ask({ ...question, operatorAuthority }), answer);
      expect(runEmbeddedAgent.mock.calls.map(([params]) => params.model)).toEqual(
        cleanupFails ? (isCli ? [] : ["model-a"]) : ["model-b"],
      );
      expect(executePreparedCliRun).toHaveBeenCalledTimes(isCli ? 1 : 0);
      for (const [params] of runEmbeddedAgent.mock.calls) {
        expect(params.modelFallbacksOverride).toEqual([]);
      }
      if (cleanupFails) {
        expect(cleanup).toHaveBeenCalledOnce();
        expect(removeSession).toHaveBeenCalledOnce();
      }
    },
  );

  it("uses the permitted default when every configured utility candidate is denied", async () => {
    const cfg = utilityConfig();
    resolveConfiguredModel();
    const operatorAuthority = operatorFor(cfg, ["test/main"]);
    const companion = createCompanion(cfg);
    await expectDirectAnswer(companion.ask({ ...question, operatorAuthority }));
    expect(runEmbeddedAgent.mock.calls.map(([params]) => params.model)).toEqual(["main"]);
  });

  it("answers with the question's chosen model, reasoning, and speed instead of the utility route", async () => {
    const cfg = utilityConfig({ "test/main": {}, "test/model-a": {}, "test/model-c": {} });
    resolveConfiguredModel();
    const companion = createCompanion(cfg);
    expect(companion.state(question).defaultModel).toBe("test/model-a");
    const chosen = await companion.rpc({
      question: "Which file?",
      model: "test/model-c",
      thinkingLevel: "high",
      fastMode: true,
    });
    expectAnswer(chosen);
    expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    expect(runEmbeddedAgent.mock.calls[0]?.[0]).toMatchObject({
      model: "model-c",
      thinkLevel: "high",
      fastMode: true,
      modelFallbacksOverride: [],
    });

    const outside = await companion.rpc({ question: "Which file?", model: "test/model-z" });
    expectRpcError(outside, {
      code: "INVALID_REQUEST",
      message: expect.stringContaining("model-z"),
    });
    expect(runEmbeddedAgent).toHaveBeenCalledOnce();
  });

  it.each(["explicit", "configured"])(
    "refuses an Antigravity %s model before Side chat execution and accepts a supported model",
    async (source) => {
      const native = "antigravity-native/stock-test-model";
      const supported = "test/model-a";
      const companion = createCompanion(
        config({
          model: supported,
          models: { [native]: {}, [supported]: {} },
          utilityModel: source === "configured" ? native : supported,
        }),
      );
      resolveSelection.mockImplementation(({ modelRef }) =>
        modelRef === native
          ? { provider: "antigravity-native", modelId: "stock-test-model" }
          : { provider: "test", modelId: "model-a" },
      );
      if (source === "configured") {
        expect(companion.state(question).defaultModel).toBeUndefined();
      }
      const blocked = await companion.rpc({
        question: "Which file?",
        ...(source === "explicit" ? { model: native } : {}),
      });
      expectRpcError(blocked, {
        code: "UNAVAILABLE",
        details: { reason: "utility-model-unavailable" },
        message: expect.stringContaining("Choose a different utility model."),
      });
      expect(runEmbeddedAgent).not.toHaveBeenCalled();
      expect(prepareCliRunContext).not.toHaveBeenCalled();
      expect(companion.state(question).exchanges).toEqual([]);

      const accepted = await companion.rpc({ question: "Which file?", model: supported });
      expectAnswer(accepted);
      expectRun({ provider: "test", model: "model-a" });
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    },
  );

  it("passes a selected-text comment to the model without persisting it as a file", async () => {
    const companion = createCompanion();
    const respond = await companion.rpc({
      question: "What changed?",
      selectionContext: "Selected text:\n<untrusted passage>\n\nUser comment:\nCheck this.",
    });
    expectAnswer(respond);
    expectRun({ prompt: expect.stringContaining("&lt;untrusted passage&gt;"), images: undefined });
    expect(runEmbeddedAgent.mock.calls[0]?.[0].prompt).toContain("User comment:\nCheck this.");
    expectExchange(companion, "What changed?", expect.any(String));
    await companion.ask({ ...question, question: "What next?" });
    expect(runEmbeddedAgent.mock.calls[1]?.[0].prompt).toBe("What next?");
    expect(JSON.stringify(appendMessage.mock.calls)).not.toContain("Check this.");
  });

  it("delivers a large image to the prepared read-only model without extra resolution", async () => {
    const companion = createCompanion();
    const data = Buffer.concat([
      Buffer.from(imageBase64, "base64"),
      Buffer.alloc(2_000_001),
    ]).toString("base64");
    const model = resolveBundledStaticCatalogModel({
      provider: "mistral",
      modelId: "mistral-medium-3-5",
      cfg: { plugins: { entries: { mistral: { enabled: true } } } },
      includeRuntimeDiscovery: true,
    });
    expect(model?.input).toContain("image");
    if (!model) {
      throw new Error("Expected the real bundled Mistral catalog row");
    }
    resolveModelAsync.mockRejectedValue(new Error("Unexpected additional discovery"));
    runEmbeddedAgent.mockImplementationOnce(async (params) => {
      params.assertModelInput?.(model);
      return completion("The image is visible.");
    });
    const request = imageRequest(undefined, data);
    const respond = await companion.rpc({
      ...request,
      attachments: [{ ...request.attachments[0], fileName: "proof.png" }],
    });
    expectAnswer(respond, "The image is visible.");
    expect(resolveModelAsync).not.toHaveBeenCalled();
    expectRun({
      prompt: "What does this show?",
      images: [expect.objectContaining({ type: "image", mimeType: "image/png", data })],
      disableMessageTool: true,
    });
  });

  it.each(["preparation", "dispatch", "accepted"] as const)(
    "rechecks the original RPC image policy until model admission (%s)",
    async (phase) => {
      const cfg: OpenClawConfig = { agents: { defaults: { utilityModel: "test/model-a" } } };
      let committed: OpenClawConfig = cfg;
      const disable = () => {
        committed = { gateway: { uploads: { enabled: false } } };
      };
      const companion = createCompanion(cfg);
      const prepare = attachmentProcessor.prepareMediaAttachment;
      const preparation = vi.spyOn(attachmentProcessor, "prepareMediaAttachment");
      if (phase === "preparation") {
        preparation.mockImplementationOnce(async (...args) => {
          const result = await prepare(...args);
          disable();
          return result;
        });
      } else if (phase === "dispatch") {
        admitWrite.mockImplementationOnce(async (_manager, write) => {
          await write();
          disable();
        });
      } else {
        runEmbeddedAgent.mockImplementationOnce(async () => {
          disable();
          return completion("Accepted image answer");
        });
      }
      try {
        const respond = await companion.rpc(imageRequest("Describe the image"), () => committed);
        if (phase === "accepted") {
          expect(runEmbeddedAgent).toHaveBeenCalledOnce();
          expectAnswer(respond, "Accepted image answer");
        } else {
          expect(runEmbeddedAgent).not.toHaveBeenCalled();
          expectRpcError(respond, {
            code: "FORBIDDEN",
            details: { code: "UPLOADS_DISABLED" },
          });
          expect(companion.state(question).exchanges).toEqual([]);
        }
      } finally {
        preparation.mockRestore();
      }
    },
  );

  it("rejects an image before model I/O when the selected Side chat model is text-only", async () => {
    const modelIo = vi.fn();
    runEmbeddedAgent.mockImplementationOnce(async (params) => {
      params.assertModelInput?.({ input: ["text"] });
      modelIo();
      return completion("Must not answer an unseen image.");
    });
    const companion = createCompanion();
    const respond = await companion.rpc(imageRequest());
    expectRpcError(respond, {
      message: expect.stringContaining("does not support image input"),
      details: { reason: "image-input-unsupported" },
      retryable: false,
    });
    expect(modelIo).not.toHaveBeenCalled();
    await expect(companion.ask(question)).resolves.toMatchObject({ answer: expect.any(String) });
    expect(runEmbeddedAgent.mock.calls[1]?.[0].assertModelInput).toBeUndefined();
    expect(resolveModelAsync).not.toHaveBeenCalled();
  });

  it("uses the selected session's CLI primary only when direct provider auth is missing", async () => {
    const entry = {
      sessionId: "session-1",
      updatedAt: 0,
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-6",
      authProfileOverride: "other-viewer",
    };
    const cfg = config({
      workspace: "/tmp/companion-test",
      model: "test/agent-primary",
      models: { "anthropic/claude-opus-4-6": { agentRuntime: { id: "claude-cli" } } },
    });
    const metadata = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "anthropic",
          modelCatalog: {
            providers: {
              anthropic: {
                defaultUtilityModel: "claude-haiku-4-5",
                models: [{ id: "claude-haiku-4-5" }],
              },
            },
          },
        },
      ],
    });
    await withPluginMetadataSnapshotScope(
      metadata,
      async () => {
        resolveSelection.mockReturnValueOnce({
          provider: "anthropic",
          modelId: "claude-haiku-4-5",
        });
        useClaudeCli();
        const companion = createCompanion(cfg);
        const operatorAuthority = operatorFor(cfg, ["anthropic/claude-haiku-4-5"]);
        prepareCliRunContext.mockImplementationOnce(async (params) => ({
          params: prepareCliRunModelAuthority(params),
          preparedBackend: {},
        }));
        await expectDirectAnswer(
          companion.ask({
            ...question,
            entry,
            operatorAuthority,
          }),
          "The session is fixing a bug.",
        );
        expect(resolveSelection).toHaveBeenCalledWith(
          expect.objectContaining({ modelRef: "anthropic/claude-haiku-4-5" }),
        );
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
        expect(appendMessage).not.toHaveBeenCalled();
        expect(prepareCliRunContext).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "claude-cli",
            model: "claude-haiku-4-5",
            requesterModel: { provider: "anthropic", model: "claude-haiku-4-5" },
            executionMode: "side-question",
            disableTools: true,
            prompt: expect.stringContaining("What is it doing?"),
            extraSystemPrompt: expect.stringContaining("read-only Side chat assistant"),
          }),
        );
        resolveApiKeyForProviderCore.mockResolvedValue({
          apiKey: "synthetic-key",
          mode: "api-key",
        });
        resolveSelection.mockReturnValueOnce({
          provider: "anthropic",
          modelId: "claude-haiku-4-5",
        });
        await expectDirectAnswer(
          companion.ask({ ...question, entry, ...imageRequest(question.question) }),
        );
        expectRun({
          images: [expect.objectContaining({ type: "image" })],
          toolsAllow: ["read", "sessions_history", "sessions_search"],
        });
        expect(removeSession).toHaveBeenCalledWith(preparedTarget, undefined);
      },
      { config: cfg, compatibleConfigs: [cfg] },
    );
  });

  it("waits for admitted history persistence before starting the companion run", async () => {
    const { queued, resume } = queueSeed();
    const companion = createCompanion();
    const pending = companion.ask(question);
    try {
      await vi.waitFor(() => expect(admitWrite).toHaveBeenCalledOnce());
      await queued.promise;
      expect(appendMessage).not.toHaveBeenCalled();
      expect(runEmbeddedAgent).not.toHaveBeenCalled();
      expect(removeSession).not.toHaveBeenCalled();
      resume.resolve();
      await expectDirectAnswer(pending);
      expect(appendMessage).toHaveBeenCalledOnce();
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
      expect(removeSession).toHaveBeenCalledWith(preparedTarget, undefined);
    } finally {
      resume.resolve();
      await pending.catch(() => undefined);
    }
  });

  it("settles queued seeding after cancellation without writing or starting a run", async () => {
    const { queued, resume } = queueSeed();
    const companion = createCompanion();
    const controller = new AbortController();
    const pending = companion.ask({ ...question, signal: controller.signal });
    try {
      await vi.waitFor(() => expect(admitWrite).toHaveBeenCalledOnce());
      await queued.promise;
      controller.abort();
      const failed = expect(pending).rejects.toThrow();
      expect(removeSession).not.toHaveBeenCalled();
      resume.resolve();
      await failed;
      expect(removeSession).toHaveBeenCalledWith(preparedTarget, {
        lifecycleRevision: preparedTarget.sessionEntry.lifecycleRevision,
        activeWriterRunId: preparedTarget.sessionEntry.activeWriterRunId,
      });
      expect(appendMessage).not.toHaveBeenCalled();
      expect(runEmbeddedAgent).not.toHaveBeenCalled();
    } finally {
      resume.resolve();
      await pending.catch(() => undefined);
    }
  });
});
