import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { isDisposableEntrypoint } from "../daemon/durable-service-entrypoint.js";
import * as setupDetection from "../system-agent/setup-inference-detect.js";
import { withEnvAsync } from "../test-utils/env.js";
import { expectPartialCall } from "../test-utils/expect-partial-call.js";
import { VERSION } from "../version.js";
import { createClackPrompter } from "../wizard/clack-prompter.js";
import { setEntrypoint } from "./onboard-entrypoint.test-support.js";
import type { GuidedOrchestrationFixture as GuidedOnboardingDeps } from "./onboard-guided-runtime.test-support.js";
import { setupGuidedCustodianTestSuite } from "./onboard-guided.custodian.test-support.js";

const testTempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("runGuidedOnboarding quick start", () => {
  const {
    canOfferGatewayService,
    ensureAuthProfileStore,
    localOnboarding,
    makeRuntime,
    pendingLocalSetup,
    promptAuthChoiceGrouped,
    readConfigFileSnapshot,
    restoreTerminalState,
    runGuidedOnboardingImpl,
    setupApplyResult,
    setupDeps,
    welcomeRpc,
  } = setupGuidedCustodianTestSuite();

  it.each(["skip", "candidate:claude-cli"])(
    "prints one completion message after quick start with %s",
    async (choice) => {
      using capture = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const rendered = createClackPrompter();
      const prompter = createWizardPrompter(
        { note: rendered.note, progress: rendered.progress, outro: rendered.outro },
        { selectValues: ["quick", "one"] },
      );
      promptAuthChoiceGrouped.mockResolvedValueOnce(choice);
      const deps = setupDeps({
        prompter,
        applySetup: vi.fn(async () => ({
          ...setupApplyResult(),
          lines: ["Workspace: /tmp/work"],
          gateway: { status: "skipped" as const, reason: "explicit" as const },
        })),
      });

      await runGuidedOnboardingImpl({}, makeRuntime(), deps);

      const transcript = capture.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(transcript).toContain("Local setup");
      const completion =
        choice === "skip"
          ? "OpenClaw setup is saved. Connect AI before opening chat."
          : "Everything's in place.";
      expect(transcript.split(completion)).toHaveLength(2);
      if (choice === "skip") {
        expect(transcript).toContain("Next steps");
        expect(transcript).not.toContain("Everything's in place.");
      }
    },
  );

  it.each([
    { accessMode: "full", handoffMode: "hatch", model: "primary" },
    { accessMode: "guarded", handoffMode: "hatch", model: "primary" },
    { accessMode: "full", handoffMode: "chat", model: "primary" },
    { accessMode: "full", handoffMode: "hatch", model: "primary", interrupted: true },
    { accessMode: "guarded", handoffMode: "hatch", model: "primary", interrupted: true },
    { accessMode: "full", handoffMode: "hatch", model: "acp" },
    { accessMode: "guarded", handoffMode: "hatch", model: "acp" },
    { accessMode: "full", handoffMode: "chat", model: "acp" },
    { accessMode: "full", handoffMode: "hatch", model: "none" },
    { accessMode: "guarded", handoffMode: "hatch", model: "none" },
  ] satisfies Array<{
    accessMode: "full" | "guarded";
    handoffMode: "hatch" | "chat";
    model: "primary" | "acp" | "none";
    interrupted?: boolean;
  }>)(
    "describes the saved model when a rerun skips AI: $accessMode, $handoffMode, model $model, interrupted $interrupted",
    async ({ accessMode, handoffMode, model, interrupted }) => {
      const hasModel = model === "primary";
      localOnboarding.persisted.config = {
        agents: {
          defaults: {
            workspace: "/tmp/openclaw-workspace",
            ...(hasModel ? { model: { primary: "openai/test-model" } } : {}),
          },
          entries: {
            main:
              model === "acp"
                ? {
                    runtime: { type: "acp", acp: { agent: "codex" } },
                    model: { primary: "openai/test-model" },
                  }
                : {},
          },
        },
        ...(interrupted ? {} : { gateway: { mode: "local" as const } }),
        wizard: { securityAcknowledgedAt: "2026-08-01T00:00:00.000Z", accessMode },
      };
      readConfigFileSnapshot.mockImplementation(async () => {
        const config = localOnboarding.persisted.config ?? {};
        const snapshot = {
          exists: true,
          valid: true,
          path: "/tmp/openclaw.json",
          issues: [],
          config,
          sourceConfigBeforeMigrations: config,
        };
        return snapshot;
      });
      if (interrupted) {
        pendingLocalSetup({
          runId: "interrupted",
          workspace: "/tmp/openclaw-workspace",
          securityAcknowledgedAt: "2026-08-01T00:00:00.000Z",
        });
      }
      const found = {
        candidates: [],
        unavailableCandidates: [],
        recommendedInstalls: [],
        manualProviders: [],
        authOptions: [],
        workspace: "/tmp/openclaw-workspace",
        setupComplete: hasModel || (model === "acp" && accessMode === "full"),
      };
      const detect = vi
        .spyOn(await import("../system-agent/setup-inference.js"), "detectSetupInference")
        .mockResolvedValue(found);
      const prompter = createWizardPrompter();
      vi.mocked(prompter.select).mockImplementation(async ({ options, initialValue }) => {
        const selected =
          options.find(({ value }) => value === "manual") ??
          options.find(({ value }) => value === initialValue);
        return selected!.value;
      });
      promptAuthChoiceGrouped.mockResolvedValueOnce("skip");
      const deps = setupDeps({ prompter, handoffMode });
      deps.listManualOptions.mockResolvedValue(found);

      await runGuidedOnboardingImpl({}, makeRuntime(), {
        ...deps,
        detect: undefined,
      });

      expect(detect).toHaveBeenCalledTimes(accessMode === "full" ? 1 : 0);
      detect.mockRestore();
      expect(deps.listManualOptions).toHaveBeenCalledTimes(accessMode === "full" ? 0 : 1);
      expect(deps.activate).not.toHaveBeenCalled();
      expect(deps.applySetup).toHaveBeenCalledTimes(interrupted ? 1 : 0);
      const nextSteps = vi
        .mocked(prompter.note)
        .mock.calls.find(([, title]) => title === "Next steps")?.[0];
      expect(nextSteps).toContain(
        hasModel
          ? "Change AI: re-run `openclaw onboard`"
          : "Add AI later: re-run `openclaw onboard`",
      );
      expect(vi.mocked(prompter.outro).mock.calls).toEqual(
        handoffMode === "chat"
          ? []
          : [
              [
                hasModel
                  ? "OpenClaw setup is saved. Your AI model settings were kept."
                  : "OpenClaw setup is saved. Connect AI before opening chat.",
              ],
            ],
      );
    },
  );

  it("keeps the connect AI guidance when a remote Gateway setup skips AI", async () => {
    localOnboarding.persisted.config = {
      agents: { defaults: { model: { primary: "openai/test-model" } }, entries: { main: {} } },
      wizard: { securityAcknowledgedAt: "2026-08-01T00:00:00.000Z" },
    };
    const prompter = createWizardPrompter();
    promptAuthChoiceGrouped.mockResolvedValueOnce("skip");

    await runGuidedOnboardingImpl({}, makeRuntime(), setupDeps({ prompter, handoffMode: "chat" }));

    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining("Add AI later: re-run `openclaw onboard`"),
      "Next steps",
    );
  });

  it("quick start restores stdin before foreground launch", async () => {
    const plain = vi.fn(async () => {});
    const prompter = createWizardPrompter({ plain }, { selectValues: ["quick", "one"] });
    const deps = setupDeps({
      prompter,
      applySetup: vi.fn(async () => ({
        ...setupApplyResult(),
        gateway: { status: "skipped" as const, reason: "explicit" as const },
      })),
    });
    promptAuthChoiceGrouped.mockImplementationOnce(async () => {
      expect(deps.activate).not.toHaveBeenCalled();
      expect(ensureAuthProfileStore).not.toHaveBeenCalled();
      expect(localOnboarding.begin).not.toHaveBeenCalled();
      expect(deps.applySetup).not.toHaveBeenCalled();
      return "candidate:claude-cli";
    });
    const runtime = makeRuntime();
    await withEnvAsync(
      {
        OPENCLAW_PROFILE: undefined,
        OPENCLAW_CONTAINER_HINT: undefined,
        OPENCLAW_LOCALE: "en",
      },
      async () => {
        await setEntrypoint(testTempDirs.make("openclaw-guided-quick-"), "durable");
        await runGuidedOnboardingImpl({}, runtime, deps);
      },
    );
    const backgroundServiceNoteIndex = vi
      .mocked(prompter.note)
      .mock.calls.findIndex(([, title]) => title === "Background service");
    expect(backgroundServiceNoteIndex).toBeGreaterThanOrEqual(0);
    const backgroundServiceNote =
      vi.mocked(prompter.note).mock.calls[backgroundServiceNoteIndex]?.[0] ?? "";
    expect(backgroundServiceNote).toContain(
      "Yes: Installs and starts the Gateway as a background service",
    );
    expect(backgroundServiceNote).toContain(
      "No: Keeps the Gateway in this terminal until you press Ctrl+C. You can install the background service later.",
    );
    expect(backgroundServiceNote).not.toContain("gateway install");
    expect(plain).not.toHaveBeenCalled();
    expect(
      vi.mocked(prompter.note).mock.invocationCallOrder[backgroundServiceNoteIndex]!,
    ).toBeLessThan(vi.mocked(prompter.confirm).mock.invocationCallOrder[0]!);
    expect(prompter.confirm).toHaveBeenCalledExactlyOnceWith({
      message: "Keep OpenClaw running in the background?",
      initialValue: true,
    });
    expect(prompter.text).not.toHaveBeenCalled();
    expect(localOnboarding.persisted.config?.telemetry).toBeUndefined();
    expect(localOnboarding.persisted.config?.wizard?.securityAcknowledgedAt).toEqual(
      expect.any(String),
    );
    expect(deps.persistAccessMode).toHaveBeenCalledWith("full");
    expect(deps.applySetup).toHaveBeenCalledWith(
      expect.objectContaining({ installDaemon: false }),
      { beforePersistentApply: expect.any(Function) },
    );
    expect(vi.mocked(deps.applySetup).mock.calls[0]?.[0].firstAgent).toBeUndefined();
    expect(deps.runSetupMemoryImportStep).not.toHaveBeenCalled();
    expect(deps.runAppRecommendations).not.toHaveBeenCalled();
    expect(deps.runBrowserHandoff).not.toHaveBeenCalled();
    expect(deps.launchHatchTui).not.toHaveBeenCalled();
    expect(deps.runForegroundGateway).toHaveBeenCalledExactlyOnceWith({
      runtime,
      firstRunChat: true,
    });
    expect(promptAuthChoiceGrouped).toHaveBeenCalledOnce();
    expect(restoreTerminalState.mock.invocationCallOrder[0]).toBeLessThan(
      deps.runForegroundGateway.mock.invocationCallOrder[0]!,
    );
    const securityNotes = vi
      .mocked(prompter.note)
      .mock.calls.filter(([message]) =>
        message.includes("https://docs.openclaw.ai/gateway/security"),
      );
    expect(securityNotes).toHaveLength(1);
    expect(prompter.note).not.toHaveBeenCalledWith(
      expect.stringContaining("Recommended safer setup"),
      expect.anything(),
    );
  });

  it("installs the background service and skips foreground hosting when accepted", async () => {
    const prompter = createWizardPrompter(
      { confirm: vi.fn(async () => true) },
      { selectValues: ["quick", "one"] },
    );
    const runBrowserHandoff = vi.fn(async () => true);
    const deps = setupDeps({ prompter, runBrowserHandoff });

    await runGuidedOnboardingImpl({}, makeRuntime(), deps);

    expect(deps.applySetup).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ installDaemon: true }),
      { beforePersistentApply: expect.any(Function) },
    );
    expect(runBrowserHandoff).toHaveBeenCalledOnce();
    expect(deps.runForegroundGateway).not.toHaveBeenCalled();
  });

  it("continues in setup chat without a foreground Gateway when the service fails", async () => {
    const prompter = createWizardPrompter(
      { confirm: vi.fn(async () => true) },
      { selectValues: ["quick", "one"] },
    );
    const deps = setupDeps({
      prompter,
      applySetup: vi.fn(async () => ({
        ...setupApplyResult(),
        gateway: { status: "failed" as const, error: "launchctl bootstrap failed" },
      })),
    });

    await runGuidedOnboardingImpl({}, makeRuntime(), deps);

    expect(deps.runForegroundGateway).not.toHaveBeenCalled();
    expect(deps.runSystemAgentChat).toHaveBeenCalledOnce();
    expect(localOnboarding.complete).not.toHaveBeenCalled();
  });

  it("stays in the foreground without asking on hosts that cannot run the service", async () => {
    canOfferGatewayService.mockResolvedValue(false);
    const plain = vi.fn(async () => {});
    const prompter = createWizardPrompter({ plain }, { selectValues: ["quick", "one"] });
    const deps = setupDeps({
      prompter,
      applySetup: vi.fn(async () => ({
        ...setupApplyResult(),
        gateway: { status: "skipped" as const, reason: "explicit" as const },
      })),
    });

    await runGuidedOnboardingImpl({}, makeRuntime(), deps);

    expect(prompter.note).not.toHaveBeenCalledWith(expect.anything(), "Background service");
    expect(plain).not.toHaveBeenCalled();
    expect(prompter.confirm).not.toHaveBeenCalled();
    expect(deps.applySetup).toHaveBeenCalledWith(
      expect.objectContaining({ installDaemon: false }),
      { beforePersistentApply: expect.any(Function) },
    );
    expect(deps.runForegroundGateway).toHaveBeenCalledOnce();
  });

  it.each(["manual", "look"])(
    "uses the saved discovery choice (%s) for saved sign-in retries",
    async (choice) => {
      localOnboarding.persisted.config = {
        wizard: { securityAcknowledgedAt: "2026-08-01T00:00:00.000Z", accessMode: "guarded" },
      };
      using retryInventory = vi
        .spyOn(setupDetection, "listSavedSetupInferenceRetryCandidates")
        .mockResolvedValue([
          {
            kind: "saved-auth:fixture%3Asaved",
            modelRef: "fixture/saved-model",
            label: "Saved fixture sign-in",
            detail: "Saved after verification failed",
            recommended: false,
            credentials: true,
          },
        ]);
      promptAuthChoiceGrouped
        .mockResolvedValueOnce("fixture-api-key")
        .mockResolvedValueOnce("skip");
      const prompter = createWizardPrompter();
      vi.mocked(prompter.select).mockImplementation(async ({ options, initialValue }) => {
        const selected =
          options.find(({ value }) => value === choice) ??
          options.find(({ value }) => value === initialValue);
        return selected!.value;
      });
      const activate = vi.fn<NonNullable<GuidedOnboardingDeps["activate"]>>(async () => ({
        ok: false,
        status: "timeout",
        error: "Fixture verification failed after saving sign-in",
      }));
      const deps = setupDeps({ prompter, activate });

      await runGuidedOnboardingImpl({ agentName: "main" }, makeRuntime(), deps);

      expect(prompter.select).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: "How would you like to start?" }),
      );
      expectPartialCall(prompter.select, {
        message: "How should I set things up?",
        initialValue: "guarded",
      });
      expect(prompter.select).toHaveBeenCalledWith(
        expect.objectContaining({ message: "May I look around to find your AI access?" }),
      );
      expect(activate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "provider-auth", authChoice: "fixture-api-key" }),
      );
      expect(promptAuthChoiceGrouped).toHaveBeenCalledTimes(2);
      const retryGroups = promptAuthChoiceGrouped.mock.calls[1]?.[0].additionalGroups;
      if (choice === "manual") {
        expect(deps.detect).not.toHaveBeenCalled();
        expect(retryInventory).not.toHaveBeenCalled();
        expect(retryGroups).toEqual([]);
        expect(deps.listManualOptions).toHaveBeenCalledOnce();
      } else {
        expect(deps.detect).toHaveBeenCalledOnce();
        expect(retryInventory).toHaveBeenCalledOnce();
        expect(retryGroups?.[0]?.options).toContainEqual(
          expect.objectContaining({ value: "candidate:saved-auth:fixture%3Asaved" }),
        );
      }
      expect(deps.persistAccessMode).not.toHaveBeenCalledWith("full");
      expect(localOnboarding.persisted.config?.wizard?.accessMode).toBe("guarded");
    },
  );

  it("custom setup keeps telemetry, first-agent, access, and provider choices in order", async () => {
    const prompter = createWizardPrompter(
      { text: vi.fn(async () => "helper"), confirm: vi.fn(async () => true) },
      { selectValues: ["custom", "one", "full"] },
    );
    const deps = setupDeps({ prompter });

    await runGuidedOnboardingImpl({}, makeRuntime(), deps);

    expect(vi.mocked(prompter.select).mock.calls.map(([params]) => params.initialValue)).toEqual([
      "quick",
      false,
      "one",
      "full",
    ]);
    const selects = vi.mocked(prompter.select).mock.invocationCallOrder;
    expect(prompter.text).not.toHaveBeenCalled();
    expect(selects[3]).toBeLessThan(promptAuthChoiceGrouped.mock.invocationCallOrder[0]!);
    expect(promptAuthChoiceGrouped.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deps.activate).mock.invocationCallOrder[0]!,
    );
    expect(prompter.confirm).toHaveBeenCalledTimes(2);
    expect(prompter.confirm).toHaveBeenLastCalledWith({
      message: "Keep OpenClaw running in the background?",
      initialValue: true,
    });
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining("Recommended safer setup"),
      "Security disclaimer",
    );
    expect(localOnboarding.persisted.config?.telemetry).toEqual({
      enabled: false,
      consentedAt: expect.any(String),
    });
    expect(vi.mocked(deps.applySetup).mock.calls[0]?.[0].firstAgent).toBeUndefined();
    expect(deps.applySetup).toHaveBeenCalledWith(expect.objectContaining({ installDaemon: true }), {
      beforePersistentApply: expect.any(Function),
    });
    expect(deps.runSetupMemoryImportStep).toHaveBeenCalledOnce();
    expect(deps.runAppRecommendations).toHaveBeenCalledOnce();
    expect(deps.runForegroundGateway).not.toHaveBeenCalled();
  });

  it("custom setup installs no background service when the operator declines it", async () => {
    const prompter = createWizardPrompter(
      {
        text: vi.fn(async () => "helper"),
        confirm: vi.fn(async ({ message }) => !message.includes("in the background")),
      },
      { selectValues: ["custom", "one", "full"] },
    );
    const deps = setupDeps({
      prompter,
      applySetup: vi.fn(async () => ({
        ...setupApplyResult(),
        gateway: { status: "skipped" as const, reason: "explicit" as const },
      })),
    });
    const runtime = makeRuntime();

    await runGuidedOnboardingImpl({}, runtime, deps);

    expect(prompter.confirm).toHaveBeenLastCalledWith({
      message: "Keep OpenClaw running in the background?",
      initialValue: true,
    });
    expect(deps.applySetup).toHaveBeenCalledWith(
      expect.objectContaining({ installDaemon: false }),
      { beforePersistentApply: expect.any(Function) },
    );
    expect(deps.launchHatchTui).not.toHaveBeenCalled();
    expect(deps.runForegroundGateway).toHaveBeenCalledExactlyOnceWith({
      runtime,
      firstRunChat: true,
    });
  });

  it("preserves external Gateway ownership and uses the existing browser handoff", async () => {
    const prompter = createWizardPrompter(undefined, { selectValues: ["quick"] });
    const runBrowserHandoff = vi.fn(async () => true);
    const deps = setupDeps({
      prompter,
      runBrowserHandoff,
      applySetup: vi.fn(async () => ({
        ...setupApplyResult(),
        gateway: { status: "skipped" as const, reason: "external" as const },
      })),
    });

    await runGuidedOnboardingImpl({}, makeRuntime(), deps);

    expect(deps.runForegroundGateway).not.toHaveBeenCalled();
    expect(runBrowserHandoff).toHaveBeenCalledOnce();
    expect(prompter.outro).toHaveBeenCalledWith("Your browser is ready — I'll be in Settings.");
  });

  it("reports failed team setup without opening a coordinator chat", async () => {
    const prompter = createWizardPrompter(undefined, { selectValues: ["quick", "team"] });
    const deps = setupDeps({
      prompter,
      applySetup: vi.fn(async () => {
        throw new Error(
          "The requested team was not created because an agent roster already exists.",
        );
      }),
    });

    await expect(runGuidedOnboardingImpl({}, makeRuntime(), deps)).rejects.toThrow(
      "Onboarding did not complete: The requested team was not created",
    );
    expect(deps.runSystemAgentChat).not.toHaveBeenCalled();
    expect(deps.runForegroundGateway).not.toHaveBeenCalled();
    expect(localOnboarding.complete).not.toHaveBeenCalled();
  });

  it.each(["Writer"])(
    "rejects coordinator %s before provider discovery or receipt creation",
    async (agentName) => {
      const prompter = createWizardPrompter(undefined, { selectValues: ["quick"] });
      const deps = setupDeps({ prompter });

      const failure = await runGuidedOnboardingImpl(
        { team: true, agentName },
        makeRuntime(),
        deps,
      ).catch((error: unknown) => error);

      expect(localOnboarding.begin).not.toHaveBeenCalled();
      expect(deps.detect).not.toHaveBeenCalled();
      expect(deps.activate).not.toHaveBeenCalled();
      expect(deps.applySetup).not.toHaveBeenCalled();
      expect(localOnboarding.states.size).toBe(0);
      expect(failure).toMatchObject({
        message: expect.stringContaining("Team member ids must be distinct"),
      });
    },
  );

  it("carries the team coordinator to the handoff without an inference config write", async () => {
    const prompter = createWizardPrompter(undefined, { selectValues: ["quick", "team"] });
    const deps = setupDeps({
      prompter,
      applySetup: vi.fn<NonNullable<GuidedOnboardingDeps["applySetup"]>>(async ({ workspace }) => {
        const config = localOnboarding.persisted.config;
        const specialists = ["researcher", "writer", "reviewer"];
        localOnboarding.persisted.config = {
          ...config,
          agents: {
            ...config?.agents,
            ownership: "explicit",
            defaults: {
              ...config?.agents?.defaults,
              workspace,
              systemAgent: { agentId: "coordinator" },
            },
            entries: Object.fromEntries(
              ["coordinator", ...specialists].map((id) => [
                id,
                {
                  workspace: `${workspace}/${id}`,
                  subagents:
                    id === "coordinator"
                      ? { allowAgents: specialists, delegationMode: "prefer" }
                      : { allowAgents: [] },
                },
              ]),
            ),
          },
        };
        return { ...setupApplyResult(), lines: ["Workspace prepared"] };
      }),
    });
    vi.mocked(deps.activate).mockResolvedValueOnce({
      ok: true,
      modelRef: "fixture/model",
      latencyMs: 1,
      lines: [],
    });
    await runGuidedOnboardingImpl({}, makeRuntime(), deps);

    expectPartialCall(prompter.select, {
      message: "What would you like to create?",
      initialValue: "one",
    });
    expect(deps.applySetup).toHaveBeenCalledWith(
      expect.objectContaining({ firstAgent: { name: "coordinator", team: true } }),
      { beforePersistentApply: expect.any(Function) },
    );
    expect(localOnboarding.begin).toHaveBeenCalledWith(
      expect.objectContaining({ teamCoordinatorId: "coordinator" }),
    );
    expect(deps.runForegroundGateway).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "coordinator", firstRunChat: false }),
    );
    expect(welcomeRpc).not.toHaveBeenCalled();
  });

  it.each([
    ["npx", "hatch", "en"],
    ["npx", "chat", "en"],
    ["npx", "hatch", "zh-CN"],
    ["npx", "hatch", "zh-TW"],
    ["durable", "hatch", "en"],
  ] as const)(
    "%s skipped-AI next steps use entrypoint commands in %s/%s",
    async (kind, handoffMode, locale) => {
      await withEnvAsync(
        {
          OPENCLAW_PROFILE: undefined,
          OPENCLAW_CONTAINER_HINT: undefined,
          OPENCLAW_LOCALE: locale,
        },
        async () => {
          const entrypoint = await setEntrypoint(
            testTempDirs.make("openclaw-guided-entrypoint-"),
            kind,
          );
          if (kind === "npx") {
            expect(await isDisposableEntrypoint(entrypoint)).toBe(true);
          }
          const prompter = createWizardPrompter(undefined, { selectValues: ["quick", "one"] });
          promptAuthChoiceGrouped.mockResolvedValueOnce("skip");
          const deps = setupDeps({ prompter, handoffMode });

          await runGuidedOnboardingImpl(
            { agentName: "main", acceptRisk: true },
            makeRuntime(),
            deps,
          );

          const notes = vi
            .mocked(prompter.note)
            .mock.calls.map(([message]) => message)
            .join("\n");
          if (kind === "npx") {
            expect(notes).toContain(`npx openclaw@${VERSION} onboard`);
            expect(notes).toContain(`npx openclaw@${VERSION} channels add`);
            expect(notes).toContain(`npx openclaw@${VERSION} dashboard`);
            expect(notes).not.toContain("`openclaw onboard`");
          } else {
            expect(notes).toContain(
              "Add AI later: re-run `openclaw onboard`\nAfter AI connects, add a channel: `openclaw channels add`\nOpen the dashboard: `openclaw dashboard`",
            );
          }
        },
      );
    },
  );
});
