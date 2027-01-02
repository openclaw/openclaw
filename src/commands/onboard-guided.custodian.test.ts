import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { formatCliFailureLines } from "../cli/failure-output.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withEnvAsync } from "../test-utils/env.js";
import { resolveUserPath } from "../utils.js";
import { VERSION } from "../version.js";
import { createClackPrompter } from "../wizard/clack-prompter.js";
import { setEntrypoint } from "./onboard-entrypoint.test-support.js";
import type { GuidedOrchestrationFixture as GuidedOnboardingDeps } from "./onboard-guided-runtime.test-support.js";
import { setupGuidedCustodianTestSuite } from "./onboard-guided.custodian.test-support.js";

const launchTuiCli = vi.hoisted(() => vi.fn(async (_opts: unknown) => undefined));
vi.mock("../tui/tui-launch.js", () => ({ launchTuiCli }));

describe("runGuidedOnboarding", () => {
  const {
    acceptGatewayService,
    candidate,
    detection,
    existingModelCandidate,
    localOnboarding,
    makeRuntime,
    pendingLocalSetup,
    promptAuthChoiceGrouped,
    readConfigFileSnapshot,
    restoreTerminalState,
    runGuidedOnboarding,
    setupApplyResult,
    setupDeps,
    withConfigMutationExclusive,
    welcomeRpc,
  } = setupGuidedCustodianTestSuite();
  beforeAll(() => {
    vi.doMock("./auth-choice-prompt.js", async () => ({
      ...(await vi.importActual<typeof import("./auth-choice-prompt.js")>(
        "./auth-choice-prompt.js",
      )),
      promptAuthChoiceGrouped,
    }));
  });
  beforeEach(() => {
    launchTuiCli.mockClear();
  });

  it("uses --skip-ui to skip both browser and terminal handoffs", async () => {
    const prompter = createWizardPrompter({ confirm: acceptGatewayService() });
    const deps = setupDeps({ prompter });

    await runGuidedOnboarding(
      { acceptRisk: true, workspace: "/tmp/work", skipUi: true },
      makeRuntime(),
      deps,
    );

    expect(deps.runBrowserHandoff).not.toHaveBeenCalled();
    expect(deps.launchHatchTui).not.toHaveBeenCalled();
    expect(welcomeRpc).not.toHaveBeenCalled();
    expect(prompter.outro).toHaveBeenCalledWith("OpenClaw is ready.");
  });

  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it.each([true, false])(
    "opens the saved welcome without a bootstrap send (direct TUI: %s)",
    async (tui) => {
      const workspace = tempDirs.make("openclaw-onboard-welcome-");
      await fs.writeFile(path.join(workspace, "BOOTSTRAP.md"), "fixture");
      const sessionKey = "agent:ada:dashboard:saved-welcome";
      welcomeRpc.mockResolvedValueOnce({ sessionKey, agentId: "ada" });
      const deps = setupDeps({
        prompter: createWizardPrompter({ confirm: acceptGatewayService() }),
      });
      await runGuidedOnboarding(
        { acceptRisk: true, workspace, agentName: "ada", tui },
        makeRuntime(),
        deps,
      );
      expect(welcomeRpc).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          method: "openclaw.setup.welcome",
          params: {},
          scopes: ["operator.admin"],
        }),
      );
      expect(deps.applySetup).toHaveBeenCalledBefore(welcomeRpc);
      if (tui) {
        expect(deps.runBrowserHandoff).not.toHaveBeenCalled();
      } else {
        expect(deps.runBrowserHandoff).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionKey, continuesInTerminal: true }),
        );
      }
      expect(deps.launchHatchTui).toHaveBeenCalledExactlyOnceWith({
        session: sessionKey,
        deliver: false,
      });
    },
  );

  it("launches the guided terminal hatch through the running Gateway", async () => {
    const prompter = createWizardPrompter({ confirm: acceptGatewayService() });
    const deps: GuidedOnboardingDeps = setupDeps({ prompter });
    delete deps.launchHatchTui;

    await runGuidedOnboarding(
      { acceptRisk: true, workspace: "/tmp/work", tui: true },
      makeRuntime(),
      deps,
    );

    expect(launchTuiCli).toHaveBeenCalledOnce();
    const options = launchTuiCli.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options).toMatchObject({ deliver: false });
    expect(options).not.toHaveProperty("local");
  });

  it.each([
    ["skip-ui", "skipUi", "durable", undefined, "openclaw gateway install"],
    ["skip-ui", "skipUi", "durable", "default", "openclaw --profile default gateway install"],
    [
      "skip-ui",
      "skipUi",
      "durable",
      "customer-production-observability-eu-west",
      "openclaw --profile customer-production-observability-eu-west gateway install",
    ],
    [
      "skip-ui",
      "skipUi",
      "npx",
      "default",
      `npx openclaw@${VERSION} --profile default gateway install`,
    ],
    [
      "skip-ui",
      "skipUi",
      "npx",
      "customer-production-observability-eu-west",
      `npx openclaw@${VERSION} --profile customer-production-observability-eu-west gateway install`,
    ],
    ["tui", "tui", "durable", undefined, "openclaw gateway install"],
  ] as const)(
    "keeps --%s after declining the background service (%s, profile=%s)",
    async (_flag, option, entrypointKind, profile, expectedInstallCommand) => {
      const chunks: string[] = [];
      const output = {
        columns: 80,
        isTTY: false,
        write: vi.fn((chunk: string) => {
          chunks.push(chunk);
          return true;
        }),
      } as unknown as NodeJS.WriteStream;
      const rendered = createClackPrompter(output);
      const plain = vi.fn(rendered.plain!);
      const prompter = createWizardPrompter({
        note: vi.fn(rendered.note),
        plain,
      });
      const deps: GuidedOnboardingDeps = setupDeps({
        prompter,
        applySetup: vi.fn(async () => ({
          ...setupApplyResult(),
          gateway: { status: "skipped" as const, reason: "explicit" as const },
        })),
      });
      delete deps.launchHatchTui;

      await withEnvAsync(
        {
          OPENCLAW_PROFILE: profile,
          OPENCLAW_CONTAINER_HINT: undefined,
          OPENCLAW_LOCALE: "en",
        },
        async () => {
          await setEntrypoint(tempDirs.make("openclaw-guided-no-fg-"), entrypointKind);
          await runGuidedOnboarding(
            { acceptRisk: true, workspace: "/tmp/work", [option]: true },
            makeRuntime(),
            deps,
          );
        },
      );

      const noteCalls = vi.mocked(prompter.note).mock.calls;
      const backgroundServiceNoteIndex = noteCalls.findIndex(
        ([, title]) => title === "Background service",
      );
      expect(backgroundServiceNoteIndex).toBeGreaterThanOrEqual(0);
      const backgroundServiceNote = noteCalls[backgroundServiceNoteIndex]?.[0] ?? "";
      expect(backgroundServiceNote).toContain(
        "Yes: Installs and starts the Gateway as a background service",
      );
      expect(backgroundServiceNote).toContain(
        "No: Skips installing the background service. Install it later with the command below.",
      );
      expect(backgroundServiceNote).not.toContain("gateway install");
      expect(backgroundServiceNote).not.toContain("until you press Ctrl+C");
      expect(plain).toHaveBeenCalledExactlyOnceWith(expectedInstallCommand);
      const confirmIndex = vi
        .mocked(prompter.confirm)
        .mock.calls.findIndex(
          ([{ message }]) => message === "Keep OpenClaw running in the background?",
        );
      expect(confirmIndex).toBeGreaterThanOrEqual(0);
      expect(
        vi.mocked(prompter.note).mock.invocationCallOrder[backgroundServiceNoteIndex]!,
      ).toBeLessThan(plain.mock.invocationCallOrder[0]!);
      expect(plain.mock.invocationCallOrder[0]!).toBeLessThan(
        vi.mocked(prompter.confirm).mock.invocationCallOrder[confirmIndex]!,
      );
      expect(chunks.join("").replaceAll("\r\n", "\n").split("\n")).toContain(
        expectedInstallCommand,
      );
      expect(prompter.confirm).toHaveBeenCalledWith({
        message: "Keep OpenClaw running in the background?",
        initialValue: true,
      });
      expect(deps.applySetup).toHaveBeenCalledWith(
        expect.objectContaining({ installDaemon: false }),
        { beforePersistentApply: expect.any(Function) },
      );
      expect(deps.runForegroundGateway).not.toHaveBeenCalled();
      expect(deps.runBrowserHandoff).not.toHaveBeenCalled();
      if (option === "tui") {
        expect(launchTuiCli).toHaveBeenCalledWith(expect.objectContaining({ local: true }));
      } else {
        expect(launchTuiCli).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps the local terminal hatch for configured reruns", async () => {
    localOnboarding.persisted.config = { gateway: {} };
    const prompter = createWizardPrompter();
    const deps: GuidedOnboardingDeps = setupDeps({ prompter });
    delete deps.launchHatchTui;

    await runGuidedOnboarding(
      { acceptRisk: true, workspace: "/tmp/work", tui: true },
      makeRuntime(),
      deps,
    );

    expect(launchTuiCli).toHaveBeenCalledOnce();
    expect(launchTuiCli).toHaveBeenCalledWith(expect.objectContaining({ local: true }));
    expect(deps.applySetup).not.toHaveBeenCalled();
  });

  it("never attempts browser handoff for remote chat onboarding", async () => {
    const prompter = createWizardPrompter();
    const runBrowserHandoff = vi.fn(async () => true);
    const deps = setupDeps({
      prompter,
      handoffMode: "chat",
      runBrowserHandoff,
    });

    await runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, makeRuntime(), deps);

    expect(runBrowserHandoff).not.toHaveBeenCalled();
    expect(deps.runSystemAgentChat).toHaveBeenCalledOnce();
    expect(deps.launchHatchTui).not.toHaveBeenCalled();
    expect(localOnboarding.read).not.toHaveBeenCalled();
    expect(localOnboarding.begin).not.toHaveBeenCalled();
  });

  it("offers a sign-in saved during remote setup for another try", async () => {
    const saved = {
      ...existingModelCandidate(),
      kind: "saved-auth:acme:setup-new" as const,
      label: "Acme sign-in",
    };
    promptAuthChoiceGrouped
      .mockResolvedValueOnce("acme")
      .mockResolvedValueOnce(`candidate:${saved.kind}`);
    const prompter = createWizardPrompter({ text: vi.fn(async () => "workspace-model") });
    const activate = vi
      .fn<NonNullable<GuidedOnboardingDeps["activate"]>>()
      .mockResolvedValueOnce({ ok: false, status: "format", error: "model not found" })
      .mockResolvedValueOnce({
        ok: true,
        modelRef: saved.modelRef,
        latencyMs: 400,
        lines: ["Connected"],
      });
    const deps = {
      ...setupDeps({
        prompter,
        handoffMode: "chat",
        detect: async () =>
          detection({
            candidates: [],
            prepareOptions: [
              { id: "acme", brandId: "acme", label: "Acme", actionLabel: "Sign in" },
            ],
          }),
        activate,
      }),
      listSavedCandidates: async () => [saved],
    };

    await runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, makeRuntime(), deps);

    expect(activate.mock.calls.map(([call]) => call.kind)).toEqual(["provider-auth", saved.kind]);
    expect(promptAuthChoiceGrouped.mock.calls[1]?.[0].additionalGroups).toEqual([
      expect.objectContaining({
        options: [expect.objectContaining({ value: `candidate:${saved.kind}` })],
      }),
    ]);
  });

  it("never replaces a configured model by fallthrough when its check fails", async () => {
    const existingModel = existingModelCandidate();
    promptAuthChoiceGrouped
      .mockResolvedValueOnce("candidate:existing-model")
      .mockResolvedValueOnce("candidate:existing-model");
    const prompter = createWizardPrompter({ confirm: acceptGatewayService() });
    const activate = vi
      .fn<NonNullable<GuidedOnboardingDeps["activate"]>>()
      .mockResolvedValueOnce({
        ok: false,
        status: "unavailable",
        error: "provider not loaded",
      })
      .mockResolvedValueOnce({
        ok: true,
        modelRef: "acme/workspace-model",
        latencyMs: 400,
        lines: ["Default model: acme/workspace-model"],
      });
    const deps = setupDeps({
      prompter,
      detect: vi.fn(async () =>
        detection({
          candidates: [existingModel, candidate("claude-cli", "Claude Code")],
        }),
      ),
      activate,
    });

    await runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, makeRuntime(), deps);

    expect(activate).toHaveBeenCalledTimes(2);
    expect(activate.mock.calls.map(([call]) => call.kind)).toEqual([
      "existing-model",
      "existing-model",
    ]);
    expect(activate.mock.calls.map(([call]) => call.modelRef)).toEqual([
      "acme/workspace-model",
      "acme/workspace-model",
    ]);
    const notes = JSON.stringify((prompter.note as ReturnType<typeof vi.fn>).mock.calls);
    expect(notes).toContain("kept unchanged");
    expect(promptAuthChoiceGrouped).toHaveBeenCalledTimes(2);
    expect(deps.launchHatchTui).toHaveBeenCalledOnce();
  });

  it("routes detected local provider setup through its provider-owned flow", async () => {
    promptAuthChoiceGrouped.mockResolvedValueOnce("ollama");
    const prompter = createWizardPrompter();
    const activate = vi.fn(async () => ({
      ok: true as const,
      modelRef: "ollama/qwen3.5:4b",
      latencyMs: 500,
      lines: ["Default model: ollama/qwen3.5:4b"],
    })) as GuidedOnboardingDeps["activate"];
    const deps = setupDeps({
      prompter,
      detect: vi.fn(async () =>
        detection({
          candidates: [],
          prepareOptions: [
            {
              id: "ollama",
              brandId: "ollama",
              label: "Ollama",
              actionLabel: "Choose connection",
            },
          ],
        }),
      ),
      activate,
    });
    const runtime = makeRuntime();

    await runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, runtime, deps);

    expect(activate).toHaveBeenCalledWith({
      kind: "provider-auth",
      authChoice: "ollama",
      workspace: "/tmp/work",
      surface: "cli",
      runtime,
      // Provider setup gets a step prompter that can go back to the provider picker.
      prompter: expect.objectContaining({ disableBackNavigation: expect.any(Function) }),
      beforePersistentEffect: expect.any(Function),
      onCommitStarted: expect.any(Function),
    });
    expect(prompter.text).not.toHaveBeenCalled();
  });

  it("cancels before detection or activation when risk is declined", async () => {
    const prompter = createWizardPrompter({ confirm: vi.fn(async () => false) });
    const deps = setupDeps({ prompter });
    const runtime = makeRuntime();

    await runGuidedOnboarding({ tui: true }, runtime, deps);

    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(deps.detect).not.toHaveBeenCalled();
    expect(deps.activate).not.toHaveBeenCalled();
  });

  it("shows copyable repair commands without opening AI when config is invalid", async () => {
    readConfigFileSnapshot.mockResolvedValueOnce({
      exists: true,
      valid: false,
      path: "/tmp/broken-openclaw.json",
      issues: [{ path: "agents.defaults.model", message: "Expected a model reference" }],
      config: {},
    });
    const prompter = createWizardPrompter();
    const deps = setupDeps({ prompter });
    const runtime = makeRuntime();

    await runGuidedOnboarding({ workspace: "/tmp/repair" }, runtime, deps);

    const notes = JSON.stringify((prompter.note as ReturnType<typeof vi.fn>).mock.calls);
    expect(notes).toContain("/tmp/broken-openclaw.json");
    expect(notes).toContain("agents.defaults.model: Expected a model reference");
    expect(prompter.outro).toHaveBeenCalledWith(expect.stringContaining("openclaw doctor --fix"));
    expect(prompter.outro).toHaveBeenCalledWith(
      expect.stringContaining("openclaw config validate"),
    );
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(deps.runSystemAgentChat).not.toHaveBeenCalled();
    expect(deps.detect).not.toHaveBeenCalled();
    expect(deps.activate).not.toHaveBeenCalled();
  });

  it("records setup ownership at inference commit and completes before optional imports", async () => {
    const prompter = createWizardPrompter();
    const activate = vi.fn<NonNullable<GuidedOnboardingDeps["activate"]>>(async (params) => {
      expect(localOnboarding.begin).not.toHaveBeenCalled();
      params.onCommitStarted?.(localOnboarding.persisted.config ?? {});
      expect(localOnboarding.states.get("/tmp/openclaw.json")?.status).toBe("pending");
      return {
        ok: true,
        modelRef: "claude-cli/opus",
        latencyMs: 50,
        lines: ["Inference verified"],
      };
    });
    const runSetupMemoryImportStep = vi.fn<
      NonNullable<GuidedOnboardingDeps["runSetupMemoryImportStep"]>
    >(async () => {
      expect(localOnboarding.states.get("/tmp/openclaw.json")?.status).toBe("completed");
      return { status: "skipped", providers: [] };
    });
    const deps = setupDeps({ prompter, activate, runSetupMemoryImportStep });

    await runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, makeRuntime(), deps);

    expect(localOnboarding.begin).toHaveBeenCalledOnce();
    expect(localOnboarding.complete).toHaveBeenCalledOnce();
    expect(localOnboarding.complete.mock.invocationCallOrder[0]).toBeLessThan(
      runSetupMemoryImportStep.mock.invocationCallOrder[0]!,
    );
  });

  it("resumes an interrupted gateway install using its approved workspace", async () => {
    const first = setupDeps({
      prompter: createWizardPrompter(),
      applySetup: vi.fn(async () => ({
        ...setupApplyResult(),
        gateway: { status: "failed" as const, error: "service install failed" },
      })),
    });

    await runGuidedOnboarding(
      { acceptRisk: true, workspace: "/tmp/approved-workspace", tui: true },
      makeRuntime(),
      first,
    );

    const pending = localOnboarding.states.get("/tmp/openclaw.json");
    expect(pending).toMatchObject({ status: "pending", workspace: "/tmp/approved-workspace" });
    expect(first.runSystemAgentChat).toHaveBeenCalledOnce();

    readConfigFileSnapshot.mockResolvedValue({
      exists: true,
      valid: true,
      path: "/tmp/openclaw.json",
      issues: [],
      config: {
        agents: {
          defaults: {
            model: { primary: "acme/workspace-model" },
            workspace: "/tmp/approved-workspace",
          },
        },
        gateway: { mode: "local" as const },
        wizard: { securityAcknowledgedAt: pending?.securityAcknowledgedAt },
      },
    });
    const retry = setupDeps({
      prompter: createWizardPrompter({ confirm: acceptGatewayService() }),
      detect: vi.fn(async () =>
        detection({
          candidates: [existingModelCandidate()],
          configuredModel: "acme/workspace-model",
          setupComplete: true,
        }),
      ),
    });

    await runGuidedOnboarding({ acceptRisk: true, tui: true }, makeRuntime(), retry);

    expect(retry.applySetup).toHaveBeenCalledWith(
      expect.objectContaining({ workspace: "/tmp/approved-workspace", resume: true }),
      { beforePersistentApply: expect.any(Function) },
    );
    expect(localOnboarding.states.get("/tmp/openclaw.json")).toMatchObject({
      status: "completed",
      runId: pending?.runId,
    });
    expect(retry.observeHandoff).toHaveBeenCalledWith(
      expect.objectContaining({ workspace: "/tmp/approved-workspace", next: "hatch" }),
    );
    expect(retry.launchHatchTui).toHaveBeenCalledWith(expect.objectContaining({ deliver: false }));
  });

  it("replaces a stale receipt when explicit onboarding owns the replacement config", async () => {
    const stale = pendingLocalSetup({
      runId: "replaced-config-run",
      workspace: "/tmp/stale-workspace",
    });
    const securityAcknowledgedAt = "2026-08-03T00:00:00.000Z";
    localOnboarding.persisted.config = { wizard: { securityAcknowledgedAt } };
    const deps = setupDeps({ prompter: createWizardPrompter() });

    await runGuidedOnboarding(
      { acceptRisk: true, workspace: "/tmp/replacement-workspace" },
      makeRuntime(),
      deps,
    );

    expect(localOnboarding.begin).toHaveBeenCalledWith(
      expect.objectContaining({
        replace: true,
        expectedRunId: stale.runId,
        securityAcknowledgedAt,
        workspace: "/tmp/replacement-workspace",
      }),
    );
    expect(localOnboarding.states.get(stale.configPath)).toMatchObject({
      status: "completed",
      securityAcknowledgedAt,
    });
  });

  it("restarts an incomplete config with its completed receipt", async () => {
    const securityAcknowledgedAt = "2026-01-01T00:00:00.000Z";
    const previous = pendingLocalSetup({
      runId: "completed-incomplete-run",
      workspace: "/tmp/old-workspace",
    });
    localOnboarding.states.set(previous.configPath, {
      ...previous,
      status: "completed",
      completedAtMs: 2,
    });
    localOnboarding.persisted.config = { wizard: { securityAcknowledgedAt } };
    const deps = setupDeps({ prompter: createWizardPrompter() });

    await runGuidedOnboarding(
      { acceptRisk: true, workspace: "/tmp/new-workspace" },
      makeRuntime(),
      deps,
    );

    expect(localOnboarding.begin).toHaveBeenCalledWith(
      expect.objectContaining({
        replace: true,
        expectedRunId: previous.runId,
        securityAcknowledgedAt,
        workspace: "/tmp/new-workspace",
      }),
    );
    expect(localOnboarding.states.get(previous.configPath)).toMatchObject({
      status: "completed",
      workspace: "/tmp/new-workspace",
      securityAcknowledgedAt,
    });
  });

  it("binds a new receipt to the acknowledgement actually won by a concurrent writer", async () => {
    const committedAcknowledgement = "2026-08-03T00:00:00.000Z";
    const deps = setupDeps({
      prompter: createWizardPrompter(),
      persistRiskAcknowledgement: async () => {
        localOnboarding.persisted.config = {
          wizard: { securityAcknowledgedAt: committedAcknowledgement },
        };
        return committedAcknowledgement;
      },
    });

    await runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, makeRuntime(), deps);

    expect(localOnboarding.begin).toHaveBeenCalledWith(
      expect.objectContaining({ securityAcknowledgedAt: committedAcknowledgement }),
    );
    expect(localOnboarding.states.get("/tmp/openclaw.json")).toMatchObject({
      status: "completed",
      securityAcknowledgedAt: committedAcknowledgement,
    });
  });

  it("rejects a replaced config before recording inference setup ownership", async () => {
    const replacementConfig: OpenClawConfig = {
      wizard: { securityAcknowledgedAt: "2026-08-03T00:00:00.000Z" },
    };
    const activate = vi.fn<NonNullable<GuidedOnboardingDeps["activate"]>>(async (params) => {
      localOnboarding.persisted.config = replacementConfig;
      params.onCommitStarted?.(replacementConfig);
      return {
        ok: true,
        modelRef: "claude-cli/opus",
        latencyMs: 50,
        lines: ["Inference verified"],
      };
    });
    const deps = setupDeps({ prompter: createWizardPrompter(), activate });

    await expect(
      runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, makeRuntime(), deps),
    ).rejects.toThrow("configuration changed before inference could be saved");

    expect(localOnboarding.begin).not.toHaveBeenCalled();
    expect(deps.applySetup).not.toHaveBeenCalled();
  });

  it("never mistakes a concurrently created config owner for a stale reset receipt", async () => {
    const competing = pendingLocalSetup({
      runId: "concurrent-config-run",
      workspace: "/tmp/concurrent-workspace",
    });
    const firstSnapshot = {
      exists: false,
      valid: true,
      path: competing.configPath,
      issues: [],
      config: {},
    };
    readConfigFileSnapshot.mockResolvedValueOnce(firstSnapshot);
    localOnboarding.persisted.config = {
      wizard: { securityAcknowledgedAt: competing.securityAcknowledgedAt },
    };
    const deps = setupDeps({
      prompter: createWizardPrompter(),
      persistRiskAcknowledgement: async () => competing.securityAcknowledgedAt,
    });

    await expect(
      runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, makeRuntime(), deps),
    ).rejects.toThrow("already owns this installation");

    expect(localOnboarding.begin).not.toHaveBeenCalled();
    expect(localOnboarding.states.get(competing.configPath)).toEqual(competing);
  });

  it("rejects an explicit workspace different from the pending approved workspace", async () => {
    const pending = pendingLocalSetup({
      runId: "approved-workspace-run",
      workspace: "/tmp/approved-workspace",
    });
    localOnboarding.persisted.config = {
      wizard: { securityAcknowledgedAt: pending.securityAcknowledgedAt },
    };
    const deps = setupDeps({ prompter: createWizardPrompter() });

    await expect(
      runGuidedOnboarding(
        { acceptRisk: true, workspace: "/tmp/different-workspace" },
        makeRuntime(),
        deps,
      ),
    ).rejects.toThrow("owns a different workspace");

    expect(localOnboarding.begin).not.toHaveBeenCalled();
    expect(deps.applySetup).not.toHaveBeenCalled();
  });

  it("rejects a resolved fleet workspace that differs from the pending approved workspace", async () => {
    const pending = pendingLocalSetup({
      runId: "approved-fleet-workspace-run",
      workspace: "/tmp/approved-workspace",
    });
    localOnboarding.persisted.config = {
      agents: {
        defaults: { workspace: "/tmp/existing-workspace" },
        entries: { main: { workspace: "/tmp/existing-workspace" } },
      },
      wizard: { securityAcknowledgedAt: pending.securityAcknowledgedAt },
    };
    const deps = setupDeps({ prompter: createWizardPrompter() });

    await expect(runGuidedOnboarding({ acceptRisk: true }, makeRuntime(), deps)).rejects.toThrow(
      "owns a different workspace",
    );

    expect(deps.applySetup).not.toHaveBeenCalled();
    expect(localOnboarding.complete).not.toHaveBeenCalled();
  });

  it("rejects replacement config identity at the setup config-write boundary", async () => {
    const setupEffects = vi.fn();
    const applySetup = vi.fn<NonNullable<GuidedOnboardingDeps["applySetup"]>>(async (params) => {
      const replacementConfig: OpenClawConfig = {
        agents: { defaults: { workspace: params.workspace } },
        wizard: { securityAcknowledgedAt: "2026-08-03T00:00:00.000Z" },
      };
      params.assertCommitPreconditions?.(replacementConfig);
      setupEffects();
      return setupApplyResult();
    });
    const deps = setupDeps({ prompter: createWizardPrompter(), applySetup });

    await runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, makeRuntime(), deps);

    expect(setupEffects).not.toHaveBeenCalled();
    expect(localOnboarding.complete).not.toHaveBeenCalled();
    expect(deps.runSystemAgentChat).toHaveBeenCalledOnce();
  });

  it.each([
    {
      label: "installation identity",
      replace: (config: OpenClawConfig): OpenClawConfig => ({
        ...config,
        wizard: { ...config.wizard, securityAcknowledgedAt: "2026-08-03T00:00:00.000Z" },
      }),
    },
    {
      label: "effective workspace",
      replace: (config: OpenClawConfig): OpenClawConfig => ({
        ...config,
        agents: {
          ...config.agents,
          defaults: { ...config.agents?.defaults, workspace: "/tmp/changed-before-lock" },
        },
      }),
    },
  ])(
    "keeps onboarding pending when $label changes before the completion lock",
    async ({ replace }) => {
      const completionLock = vi.fn(async (effect: (config: OpenClawConfig) => Promise<unknown>) => {
        localOnboarding.persisted.config = replace(localOnboarding.persisted.config ?? {});
        return await effect(localOnboarding.persisted.config);
      });
      const deps = setupDeps({
        prompter: createWizardPrompter(),
        applySetup: vi.fn(async () => {
          withConfigMutationExclusive.mockImplementationOnce(completionLock);
          return setupApplyResult();
        }),
      });

      await runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, makeRuntime(), deps);

      expect(completionLock).toHaveBeenCalledOnce();
      expect(localOnboarding.states.get("/tmp/openclaw.json")?.status).toBe("pending");
      expect(localOnboarding.complete).not.toHaveBeenCalled();
      expect(deps.runSystemAgentChat).toHaveBeenCalledOnce();
    },
  );

  it("rejects a concurrent fresh owner before the inference config can commit", async () => {
    const competing = pendingLocalSetup({
      runId: "competing-run",
      workspace: "/tmp/competing-workspace",
    });
    localOnboarding.states.delete(competing.configPath);
    const deps = setupDeps({
      prompter: createWizardPrompter(),
      persistRiskAcknowledgement: async (config) => {
        localOnboarding.persisted.config = config;
        localOnboarding.states.set("/tmp/openclaw.json", competing);
      },
    });

    await expect(
      runGuidedOnboarding({ acceptRisk: true, workspace: "/tmp/work" }, makeRuntime(), deps),
    ).rejects.toThrow("already owns this installation");

    expect(localOnboarding.states.get("/tmp/openclaw.json")).toEqual(competing);
    expect(localOnboarding.complete).not.toHaveBeenCalled();
    expect(deps.applySetup).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "handles workspace failure without ignoring --skip-ui (%s)",
    async (skipUi) => {
      const title = "Workspace setup failed";
      const detail = "workspace could not be prepared";
      const stop = vi.fn();
      const prompter = createWizardPrompter({ progress: () => ({ update: vi.fn(), stop }) });
      const applySetup = vi.fn<NonNullable<GuidedOnboardingDeps["applySetup"]>>(async () => ({
        ...setupApplyResult(),
        workspaceReady: false,
      }));
      const deps = setupDeps({ prompter, applySetup });
      const runtime = makeRuntime();

      const setup = runGuidedOnboarding(
        { acceptRisk: true, workspace: "/tmp/work", skipUi },
        runtime,
        deps,
      );
      if (skipUi) {
        await expect(setup).rejects.toThrow(detail);
        expect(deps.runSystemAgentChat).not.toHaveBeenCalled();
        expect(welcomeRpc).not.toHaveBeenCalled();
        return;
      }
      await setup;

      expect(deps.launchHatchTui).not.toHaveBeenCalled();
      expect(deps.runSystemAgentChat).toHaveBeenCalledWith("/tmp/work", runtime, true, "main");
      const notes = JSON.stringify((prompter.note as ReturnType<typeof vi.fn>).mock.calls);
      expect(notes).toContain(detail);
      expect(notes).toContain("Let's finish together in chat instead.");
      expect(stop).toHaveBeenLastCalledWith(title);
      expect(stop).not.toHaveBeenCalledWith("AI check failed.");
      expect(prompter.note).toHaveBeenCalledWith(expect.stringContaining(detail), title);
    },
  );

  const fixtureToken = "sk-abcdefghijklmnopqrstuv";
  const serviceError = `Gateway service install failed. Authorization: Bearer ${fixtureToken}`;
  const workspaceWarning = "EEXIST: sessions directory is blocked";
  function useResolvedSnapshotPath() {
    const readSnapshot = expectDefined(
      readConfigFileSnapshot.getMockImplementation(),
      "custodian config snapshot fixture",
    );
    readConfigFileSnapshot.mockImplementation(async () => {
      const snapshot = await readSnapshot();
      return { ...snapshot, path: resolveUserPath(snapshot.path) };
    });
  }

  it("keeps the redacted Gateway restart note for team setup with --skip-ui", async () => {
    useResolvedSnapshotPath();
    const prompter = createWizardPrompter();
    const failure = `Gateway restart failed. Authorization: Bearer ${fixtureToken}`;
    const applySetup = vi.fn<NonNullable<GuidedOnboardingDeps["applySetup"]>>(async () => ({
      ...setupApplyResult(),
      lines: [`Gateway service: ${failure}`],
      gateway: { status: "failed" as const, error: failure },
    }));
    const deps = setupDeps({ prompter, applySetup });
    await expect(
      runGuidedOnboarding(
        { acceptRisk: true, team: true, workspace: "/tmp/work", skipUi: true },
        makeRuntime(),
        deps,
      ),
    ).rejects.toThrow("openclaw agents list");
    const notes = JSON.stringify(vi.mocked(prompter.note).mock.calls);
    expect(notes).toContain("Gateway restart failed.");
    expect(notes).not.toContain(fixtureToken);
    expect(deps.runSystemAgentChat).not.toHaveBeenCalled();
  });

  it("preserves unexpected setup errors for the --skip-ui debug renderer", async () => {
    useResolvedSnapshotPath();
    const failure = new Error("ENOSPC: config write failed");
    failure.stack =
      "Error: ENOSPC: config write failed\n    at writeConfigFixture (config.ts:20:3)";
    const applySetup = vi
      .fn<NonNullable<GuidedOnboardingDeps["applySetup"]>>()
      .mockRejectedValue(failure);
    const deps = setupDeps({ prompter: createWizardPrompter(), applySetup });
    const error: unknown = await runGuidedOnboarding(
      { acceptRisk: true, workspace: "/tmp/work", skipUi: true },
      makeRuntime(),
      deps,
    ).catch((cause: unknown) => cause);
    expect(error).toBe(failure);
    const output = formatCliFailureLines({
      title: "Onboarding failed",
      error,
      argv: ["node", "openclaw", "onboard", "--skip-ui"],
      env: { OPENCLAW_DEBUG: "1" },
    }).join("\n");
    expect(output).toContain("writeConfigFixture");
    expect(output).not.toContain("After resolving the error");
  });

  it.each([
    {
      name: "workspace",
      result: { workspaceReady: false },
      detail: "The agent workspace could not be prepared.",
    },
    {
      name: "Gateway",
      result: {
        lines: [`Gateway service: ${serviceError}`],
        gateway: {
          status: "failed" as const,
          error: serviceError,
        },
      },
      detail: "Gateway service install failed.",
    },
    {
      name: "combined workspace and Gateway",
      result: {
        workspaceReady: false,
        lines: [
          `${workspaceWarning}. Authorization: Bearer ${fixtureToken}`,
          `Gateway service: ${serviceError}`,
        ],
        gateway: { status: "failed" as const, error: serviceError },
      },
      detail: "The agent workspace could not be prepared.",
    },
  ])("returns a $name apply failure to the terminal with --skip-ui", async ({ result, detail }) => {
    const prompter = createWizardPrompter();
    useResolvedSnapshotPath();
    const applySetup = vi.fn<NonNullable<GuidedOnboardingDeps["applySetup"]>>(async () => ({
      ...setupApplyResult(),
      ...result,
    }));
    const deps = setupDeps({ prompter, applySetup });

    const onboarding = runGuidedOnboarding(
      { acceptRisk: true, workspace: "/tmp/work", skipUi: true },
      makeRuntime(),
      deps,
    );

    const error: unknown = await onboarding.catch((cause: unknown) => cause);
    const output = formatCliFailureLines({
      title: "Onboarding failed",
      error,
      argv: ["node", "openclaw", "onboard", "--skip-ui"],
      env: {},
    }).join("\n");
    expect(output).toContain(detail);
    expect(output).toContain("openclaw onboard --skip-ui` with your other setup options");
    expect(output).toContain("Omit --reset and --reset-scope to resume setup");
    expect(output).not.toContain(fixtureToken);
    const notes = JSON.stringify(vi.mocked(prompter.note).mock.calls);
    expect(notes).not.toContain(fixtureToken);
    if (result.workspaceReady === false && result.gateway?.status === "failed") {
      expect(notes).toContain(workspaceWarning);
      expect(output).toContain("Gateway service install failed.");
    }
    expect(deps.activate).toHaveBeenCalledOnce();
    expect(applySetup).toHaveBeenCalledOnce();
    expect(deps.runSystemAgentChat).not.toHaveBeenCalled();
    expect(deps.runBrowserHandoff).not.toHaveBeenCalled();
    expect(deps.launchHatchTui).not.toHaveBeenCalled();
    expect(deps.runForegroundGateway).not.toHaveBeenCalled();
    expect(prompter.outro).not.toHaveBeenCalled();
    expect(localOnboarding.complete).not.toHaveBeenCalled();
    expect(restoreTerminalState).toHaveBeenCalledWith("setup finish", {
      resumeStdinIfPaused: false,
    });
  });

  it("returns a utility-only installation to the setup assistant instead of regular agent hatch", async () => {
    const config: OpenClawConfig = {
      meta: { migrations: { utilityModelSeparation: true } },
      agents: {
        defaults: { utilityModel: "fixture/small", workspace: "/tmp/work" },
        entries: { main: { workspace: "/tmp/work" } },
      },
      gateway: { mode: "local" },
      wizard: { securityAcknowledgedAt: "2026-09-16T00:00:00.000Z" },
    };
    localOnboarding.persisted.config = config;
    const prompter = createWizardPrompter();
    const utilityCandidate = {
      kind: "provider-auto:fixture" as const,
      label: "Local setup helper",
      detail: "Setup and utility",
      modelRef: "fixture/small",
      modelTarget: "utility" as const,
      recommended: false as const,
    };
    const activate = vi.fn(async () => ({
      ok: true as const,
      modelRef: "fixture/small",
      modelTarget: "utility" as const,
      latencyMs: 100,
      lines: ["Utility model verified"],
    }));
    const deps = setupDeps({
      prompter,
      activate,
      detect: async () =>
        detection({ candidates: [utilityCandidate], setupModel: "fixture/small" }),
    });
    await runGuidedOnboarding({ acceptRisk: true, tui: true }, makeRuntime(), deps);
    expect(activate).toHaveBeenCalledWith(
      expect.objectContaining({ modelTarget: "utility", modelRef: "fixture/small" }),
    );
    expect(deps.launchHatchTui).not.toHaveBeenCalled();
    expect(deps.runSystemAgentChat).toHaveBeenCalledOnce();
    expect(deps.runAppRecommendations).not.toHaveBeenCalled();
    expect(localOnboarding.persisted.config?.agents?.defaults?.model).toBeUndefined();
  });
});
