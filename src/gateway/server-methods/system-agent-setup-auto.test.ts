import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  SetupInferenceCandidate,
  SetupInferenceDetection,
} from "../../setup-inference/setup-inference-core.js";
import { createWizardSessionTracker } from "../server-wizard-sessions.js";
import { SetupAdmissionBusyError } from "./setup-admission.js";
import { runGatewayAutomaticSetup } from "./system-agent-setup-auto.js";
import type { GatewayRequestContext } from "./types.js";

const fixture = vi.hoisted(() => ({
  automaticLimit: vi.fn<() => number | undefined>(() => undefined),
  detect: vi.fn<() => Promise<SetupInferenceDetection>>(),
  activate: vi.fn(),
  prepare: vi.fn(),
  readConfig: vi.fn(),
  commit: vi.fn(async ({ config }: { config: OpenClawConfig }) => config),
  audit: vi.fn(async () => {}),
}));

// mock-isolation: Discovery must never use this host's credentials.
vi.mock("../../setup-inference/setup-inference-detect.js", () => ({
  scanSetupInference: async () => ({
    detection: await fixture.detect(),
    automaticLimit: fixture.automaticLimit(),
  }),
}));
// mock-isolation: Keep real admission without provider subprocesses.
vi.mock("./system-agent-execution.js", () => ({
  createSystemAgentGatewayRuntime: () => ({ log: vi.fn(), error: vi.fn(), exit: vi.fn() }),
  runSystemAgentGatewayTask: async <T>(task: () => Promise<T>) => await task(),
  activateGatewaySetupInference: fixture.activate,
}));
// mock-isolation: Managed installation is covered by Codex preparation tests.
vi.mock("../../setup-inference/setup-inference-codex.js", () => ({
  prepareAutomaticSetupCodex: fixture.prepare,
}));
// mock-isolation: Config snapshots are fixed inputs; admission alone touches disk.
vi.mock("../../config/config.js", () => ({ readConfigFileSnapshot: fixture.readConfig }));
// mock-isolation: Observe requested config without applying it to the runtime.
vi.mock("../../setup-inference/setup-inference-transition.js", () => ({
  commitSetupInferenceActivation: fixture.commit,
  captureSetupInferenceFileUndo: vi.fn(),
  setupConfigPatchConflicts: vi.fn(),
}));
// mock-isolation: The mocked commit never invokes the config writer.
vi.mock("../../plugins/install-record-commit.js", () => ({
  transformConfigWithPendingPluginInstalls: vi.fn(),
}));
// mock-isolation: Do not inspect the developer's plugin inventory.
vi.mock("../../plugins/plugin-metadata-snapshot.js", () => ({
  resolvePluginMetadataSnapshot: () => ({ index: { plugins: [] } }),
}));
// mock-isolation: Use shipped declarations without scanning host plugins.
vi.mock("../../plugins/manifest-contract-eligibility.js", () => ({
  loadManifestMetadataSnapshot: () => ({ plugins: [] }),
}));
// mock-isolation: Never append audit events to the operator's database.
vi.mock("../../infra/system-agent-audit.js", () => ({
  appendSystemAgentAuditEntry: fixture.audit,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const presentedCodex = {
  kind: "codex-cli" as const,
  modelRef: "openai/model",
  label: "Codex",
  detail: "Stored credentials found",
  brandId: "openai",
};
const presentedOpenai = {
  kind: "openai-api-key" as const,
  modelRef: "openai/model",
  label: "OpenAI API key",
  detail: "OPENAI_API_KEY set",
};
const codex: SetupInferenceCandidate = { ...presentedCodex, credentials: true, recommended: false };
const openai: SetupInferenceCandidate = {
  ...presentedOpenai,
  credentials: true,
  recommended: false,
};
const ollama: SetupInferenceCandidate = {
  kind: "provider-auto:ollama-local",
  modelRef: "ollama/fixture",
  label: "Ollama",
  detail: "Available locally",
  credentials: true,
  recommended: false,
};

const presentedLlama = {
  kind: "provider-auto:llama-app" as const,
  modelRef: "llama-app/ggml-org/model:Q4_K_M",
  label: "Llama",
  detail: "Available locally",
  brandId: "llama-app",
};
const llama: SetupInferenceCandidate = {
  ...presentedLlama,
  credentials: true,
  recommended: false,
};

const chatGptSignIn = {
  id: "openai-device-code",
  brandId: "openai",
  label: "ChatGPT",
  kind: "device-code" as const,
  featured: true,
};
const separateSignIn = { authOptionId: chatGptSignIn.id, label: chatGptSignIn.label };

function detection(
  candidates: SetupInferenceCandidate[] = [],
  overrides: Partial<SetupInferenceDetection> = {},
): SetupInferenceDetection {
  return {
    candidates,
    authOptions: [chatGptSignIn],
    manualProviders: [],
    recommendedInstalls: [],
    unavailableCandidates: [],
    workspace: "/fixture/workspace",
    setupComplete: false,
    ...overrides,
  };
}

function expectUnused(...mocks: unknown[]) {
  for (const mock of mocks) {
    expect(mock).not.toHaveBeenCalled();
  }
}

function context(): GatewayRequestContext {
  return createWizardSessionTracker() as GatewayRequestContext;
}
const runSetup = () => runGatewayAutomaticSetup(context());

function pauseDiscovery() {
  const started = createDeferred();
  const discovered = createDeferred<SetupInferenceDetection>();
  fixture.detect.mockImplementationOnce(() => {
    started.resolve();
    return discovered.promise;
  });
  return { started, discovered };
}

function expectActivationKinds(...kinds: string[]) {
  expect(fixture.activate.mock.calls.map(([params]) => params.kind)).toEqual(kinds);
}

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("setup-auto-admission-"));
  fixture.detect.mockResolvedValue(detection());
  fixture.activate.mockResolvedValue({
    ok: true,
    modelRef: codex.modelRef,
    latencyMs: 1,
    lines: [],
  });
  fixture.readConfig.mockResolvedValue({ config: {}, runtimeConfig: {}, sourceConfig: {} });
  fixture.prepare.mockResolvedValue({ error: "Could not install the official Codex plugin." });
  fixture.audit.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("Gateway automatic inference setup", () => {
  it.each([
    { candidates: [llama, codex, openai], kinds: [codex.kind, openai.kind, llama.kind] },
    { candidates: [llama], kinds: [llama.kind] },
    { candidates: [], kinds: [] },
  ])("returns only alternatives on incomplete discovery: $kinds", async ({ candidates, kinds }) => {
    fixture.automaticLimit.mockReturnValueOnce(0);
    fixture.detect.mockResolvedValueOnce(detection(candidates));
    const result = await runSetup();
    expect(result).toMatchObject({ status: "unavailable", attempts: [], installedPlugins: [] });
    expect(result.alternatives.map(({ kind }) => kind)).toEqual(kinds);
    expectUnused(fixture.activate, fixture.prepare, fixture.commit, fixture.audit);
  });

  it("tries the settled prefix on incomplete discovery without falling through to setup", async () => {
    fixture.automaticLimit.mockReturnValueOnce(2);
    fixture.detect.mockResolvedValueOnce(detection([llama, openai, codex]));
    fixture.activate
      .mockResolvedValueOnce({ ok: false, status: "timeout", error: "timed out" })
      .mockResolvedValueOnce({ ok: false, status: "timeout", error: "timed out" });
    const result = await runSetup();
    expect(result.status).toBe("unavailable");
    expectActivationKinds(codex.kind, openai.kind);
    expect(result.alternatives.map(({ kind }) => kind)).toEqual([llama.kind]);
    expectUnused(fixture.prepare, fixture.commit, fixture.audit);
  });

  it.each([true, false])(
    "preserves Codex activation or sign-in on incomplete refresh (authenticated: %s)",
    async (authenticated) => {
      fixture.automaticLimit
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(authenticated ? 1 : 0);
      fixture.detect
        .mockResolvedValueOnce(detection())
        .mockResolvedValueOnce(detection(authenticated ? [codex] : []));
      fixture.prepare.mockResolvedValueOnce({ config: {} });
      const result = await runSetup();
      if (authenticated) {
        expect(result).toMatchObject({ status: "activated", selected: { kind: codex.kind } });
        expectActivationKinds(codex.kind);
      } else {
        expect(result).toMatchObject({ status: "needs-sign-in", signIn: separateSignIn });
        expectUnused(fixture.activate);
      }
      expect(fixture.prepare).toHaveBeenCalledTimes(1);
    },
  );

  it("does not activate a late Codex candidate after an incomplete refresh", async () => {
    fixture.automaticLimit.mockReturnValueOnce(undefined).mockReturnValueOnce(0);
    fixture.detect.mockResolvedValueOnce(detection()).mockResolvedValueOnce(detection([codex]));
    fixture.prepare.mockResolvedValueOnce({ config: {} });
    expect(await runSetup()).toMatchObject({
      status: "unavailable",
      attempts: [],
      alternatives: [{ kind: codex.kind }],
    });
    expect(fixture.prepare).toHaveBeenCalledTimes(1);
    expectUnused(fixture.activate);
  });

  it("surfaces detection errors before choosing or preparing any inference route", async () => {
    fixture.detect.mockRejectedValueOnce(new Error("Codex detection failed: permission denied"));

    await expect(runSetup()).rejects.toThrow("Codex detection failed: permission denied");
    expectUnused(fixture.activate, fixture.prepare, fixture.commit);
  });

  it.each(["unavailable", "unknown", "timeout", "throw"] as const)(
    "shows Codex inspection failure without activating Ollama: %s",
    async (failureMode) => {
      fixture.detect.mockResolvedValueOnce(detection([ollama, codex]));
      const error = "Cannot inspect Codex processes. Check process inspection permissions.";
      if (failureMode === "throw") {
        fixture.activate.mockRejectedValueOnce(new Error(error));
      } else {
        fixture.activate.mockResolvedValueOnce({ ok: false, status: failureMode, error });
      }

      expect(await runSetup()).toMatchObject({
        status: "unavailable",
        attempts: [{ kind: "codex-cli", label: "Codex", error }],
        alternatives: [{ kind: ollama.kind, modelRef: ollama.modelRef }],
      });
      expectActivationKinds("codex-cli");
      expectUnused(fixture.prepare, fixture.commit);
    },
  );

  it.each(["rate_limit", "billing", "format", "timeout", "unknown"] as const)(
    "can select Ollama after an ordinary Codex model failure: %s",
    async (status) => {
      fixture.detect.mockResolvedValueOnce(detection([ollama, codex]));
      fixture.activate
        .mockResolvedValueOnce({ ok: false, status, error: "Model request failed." })
        .mockResolvedValueOnce({ ok: true, modelRef: ollama.modelRef, latencyMs: 1, lines: [] });

      expect(await runSetup()).toMatchObject({
        status: "activated",
        selected: { kind: ollama.kind, modelRef: ollama.modelRef },
        attempts: [{ kind: "codex-cli", error: "Model request failed." }],
      });
      expect(fixture.prepare).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: "Ollama when Llama is absent", selected: ollama, candidates: [ollama] },
    { label: "Llama before other local providers", selected: llama, candidates: [ollama, llama] },
  ])("selects $label without installing another runtime", async ({ selected, candidates }) => {
    fixture.detect.mockResolvedValueOnce(detection(candidates));
    fixture.activate.mockResolvedValueOnce({
      ok: true,
      modelRef: selected.modelRef,
      latencyMs: 1,
      lines: [],
    });

    expect(await runSetup()).toMatchObject({
      status: "activated",
      selected: { kind: selected.kind, modelRef: selected.modelRef },
      attempts: [],
    });
    expectActivationKinds(selected.kind);
    expect(fixture.prepare).not.toHaveBeenCalled();
  });
  it.each(["user", "agent"] as const)(
    "returns the configured model, ranked alternatives, and %s sharing without a write",
    async (homeScope) => {
      fixture.readConfig.mockResolvedValue({
        config: {
          agents: {
            defaults: {
              model: codex.modelRef,
              models: { [codex.modelRef]: { agentRuntime: { id: "codex" } } },
            },
          },
          plugins: { entries: { codex: { config: { appServer: { homeScope } } } } },
        },
      });
      fixture.detect.mockResolvedValue(
        detection([llama, openai, { ...codex, kind: "existing-model" }, codex], {
          setupComplete: true,
        }),
      );
      const result = await runSetup();
      expect(result).toEqual({
        status: "configured",
        selected: {
          ...presentedCodex,
          kind: "existing-model",
          ...(homeScope === "user" ? { shared: true } : {}),
        },
        ...(homeScope === "user" ? { separateSignIn } : {}),
        alternatives: [presentedCodex, presentedOpenai, presentedLlama],
        attempts: [],
        installedPlugins: [],
      });
      expectUnused(fixture.activate, fixture.prepare, fixture.commit, fixture.audit);
    },
  );

  it("records a failed saved sign-in and activates the next ranked route", async () => {
    const saved: SetupInferenceCandidate = {
      ...openai,
      kind: "saved-auth:expired",
      label: "Saved sign-in",
    };
    fixture.detect.mockResolvedValue(detection([openai, codex, saved]));
    fixture.activate.mockResolvedValueOnce({
      ok: false,
      status: "auth",
      error: "Saved sign-in expired.",
    });

    expect(await runSetup()).toEqual({
      status: "activated",
      selected: { ...presentedCodex, shared: true },
      separateSignIn,
      alternatives: [presentedOpenai],
      attempts: [{ kind: saved.kind, label: saved.label, error: "Saved sign-in expired." }],
      installedPlugins: ["codex"],
    });
    expectActivationKinds(saved.kind, "codex-cli");
    expect(fixture.activate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "codex-cli",
        automaticSetup: true,
        activationConfirmed: true,
        nativeSessionCatalogsEnabled: false,
      }),
    );
    expect(fixture.prepare).not.toHaveBeenCalled();
  });

  it("limits activation to four attempts even after Codex preparation discovers credentials", async () => {
    const candidates: SetupInferenceCandidate[] = [];
    for (const id of ["e", "d", "c", "b", "a"]) {
      candidates.push({ ...openai, kind: `saved-auth:${id}`, label: `Saved ${id}` });
    }
    fixture.detect
      .mockResolvedValueOnce(detection(candidates))
      .mockResolvedValueOnce(detection([codex]));
    fixture.activate.mockResolvedValue({ ok: false, status: "auth", error: "Sign-in expired." });
    fixture.prepare.mockResolvedValue({ ok: true, config: {} });

    expect(await runSetup()).toEqual({
      status: "needs-sign-in",
      signIn: separateSignIn,
      alternatives: [],
      attempts: [
        ...["a", "b", "c"].map((id) => ({
          kind: `saved-auth:${id}`,
          label: `Saved ${id}`,
          error: "Sign-in expired.",
        })),
        { kind: "codex-cli", label: "Codex", error: "Sign-in expired." },
      ],
      installedPlugins: ["codex"],
    });
  });

  it.each([
    { status: "unavailable", error: "The local model needs more memory. Load a smaller model." },
    { status: "timeout", error: "The local model did not respond. Check the server and retry." },
  ] as const)(
    "keeps a $status candidate failure when Codex needs a login",
    async ({ status, error }) => {
      fixture.detect.mockResolvedValueOnce(detection([ollama])).mockResolvedValueOnce(detection());
      fixture.activate.mockResolvedValueOnce({ ok: false, status, error });
      fixture.prepare.mockResolvedValue({ ok: true, config: {} });

      expect(await runSetup()).toMatchObject({
        status: "unavailable",
        signIn: separateSignIn,
        attempts: [{ kind: ollama.kind, label: ollama.label, error }],
      });
    },
  );

  it("preserves mixed credential and capacity failures without making sign-in the diagnosis", async () => {
    fixture.detect
      .mockResolvedValueOnce(detection([openai, ollama]))
      .mockResolvedValueOnce(detection([codex]));
    fixture.activate
      .mockResolvedValueOnce({ ok: false, status: "auth", error: "API key is missing." })
      .mockResolvedValueOnce({
        ok: false,
        status: "unavailable",
        error: "Not enough memory to load the local model.",
      })
      .mockResolvedValueOnce({ ok: false, status: "auth", error: "ChatGPT login expired." });
    fixture.prepare.mockResolvedValue({ ok: true, config: {} });

    expect(await runSetup()).toMatchObject({
      status: "unavailable",
      signIn: separateSignIn,
      attempts: [
        { kind: openai.kind, error: "API key is missing." },
        { kind: ollama.kind, error: "Not enough memory to load the local model." },
        { kind: codex.kind, error: "ChatGPT login expired." },
      ],
    });
  });

  it("joins concurrent callers before activation and holds admission against an independent context", async () => {
    const { started, discovered } = pauseDiscovery();
    const gateway = context();
    const first = runGatewayAutomaticSetup(gateway);
    try {
      await awaitGateBeforeSettlement(started.promise, first, "setup ended before discovery");
      const joined = runGatewayAutomaticSetup(gateway);
      expect(joined).toBe(first);
      await expect(runSetup()).rejects.toBeInstanceOf(SetupAdmissionBusyError);
      expect(fixture.activate).not.toHaveBeenCalled();
      discovered.resolve(detection([codex]));
      expect(await joined).toMatchObject({ status: "activated", selected: presentedCodex });
      expect(fixture.activate).toHaveBeenCalledOnce();
    } finally {
      discovered.resolve(detection());
      await first;
    }
  });

  it.each([false, true])(
    "prepares Codex and returns sign-in despite audit failure: %s",
    async (auditFails) => {
      if (auditFails) {
        fixture.audit.mockRejectedValueOnce(new Error("audit store unavailable"));
      }
      const prepared: OpenClawConfig = {
        plugins: {
          entries: {
            codex: {
              enabled: true,
              ...(auditFails ? { config: { sessionCatalog: { enabled: true } } } : {}),
            },
            ...(auditFails
              ? { anthropic: { config: { sessionCatalog: { enabled: false } } } }
              : {}),
          },
        },
      };
      fixture.prepare.mockResolvedValue({ ok: true, config: prepared });
      fixture.detect.mockResolvedValueOnce(detection()).mockResolvedValueOnce(
        detection([], {
          authOptions: [
            {
              id: "openai-codex",
              brandId: "openai",
              label: "ChatGPT",
              kind: "oauth",
              featured: true,
            },
          ],
        }),
      );

      expect(await runSetup()).toEqual({
        status: "needs-sign-in",
        alternatives: [],
        attempts: [],
        installedPlugins: ["codex"],
        signIn: { authOptionId: "openai-codex", label: "ChatGPT" },
      });
      expect(fixture.activate).not.toHaveBeenCalled();
      expect(fixture.commit).toHaveBeenCalledWith(
        expect.objectContaining({
          requireApplied: true,
          config: {
            plugins: {
              entries: {
                codex: { enabled: true, config: { sessionCatalog: { enabled: auditFails } } },
                anthropic: { config: { sessionCatalog: { enabled: false } } },
              },
            },
          },
        }),
      );
    },
  );
});
