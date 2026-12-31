import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { MODEL_NOT_FOUND_USER_TEXT } from "../agents/embedded-agent-helpers/error-text.js";
import type { SetupInferenceCandidate } from "../system-agent/setup-inference-core.js";
import { WizardNavigationError, type WizardSelectParams } from "../wizard/prompts.js";
import { runManualStage } from "./onboard-guided-manual.js";

vi.mock("../agents/auth-profiles.runtime.js", () => ({
  ensureAuthProfileStore: () => ({ version: 1, profiles: {} }),
}));
vi.mock("../plugins/provider-setup-availability.js", () => ({
  detectAvailableSetupProviderIds: async () => new Set(),
}));
vi.mock("../flows/provider-flow.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flows/provider-flow.js")>()),
  resolveProviderSetupFlowContributions: () => [
    {
      providerId: "fixture",
      source: "install-catalog",
      option: {
        value: "fixture-api-key",
        label: "Fixture API key",
        group: { id: "fixture", label: "Fixture" },
      },
    },
    {
      providerId: "gateway",
      source: "manifest",
      option: {
        value: "gateway-account-key",
        label: "Gateway account ID and key",
        group: { id: "gateway", label: "Gateway" },
      },
    },
    {
      providerId: "listed",
      source: "manifest",
      option: {
        value: "fixture-free",
        label: "Fixture free models",
        group: { id: "listed", label: "Listed" },
      },
    },
  ],
}));

beforeEach(() => {
  vi.stubEnv("OPENCLAW_LOCALE", "en");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("guided provider catalog", () => {
  it.each(["newly saved", "previously saved"])(
    "lets the user select a different model with a %s sign-in after verification fails",
    async (source) => {
      const savedKind = "saved-auth:fixture%3Asetup" as const;
      const modelRef = "fixture/previously-selected";
      const alternateModelRef = "fixture/team/alternate@20261124";
      const savedCandidate = {
        kind: savedKind,
        modelRef,
        label: "Saved fixture sign-in",
        detail: modelRef,
        recommended: false,
        credentials: true,
      };
      const alreadySaved = source === "previously saved";
      const detection = {
        candidates: alreadySaved ? [savedCandidate] : [],
        unavailableCandidates: [],
        manualProviders: [],
        authOptions: [],
        recommendedInstalls: [],
        workspace: "/tmp/fixture-workspace",
        setupComplete: false,
      };
      let profileSaved = alreadySaved;
      const activate = vi.fn<Parameters<typeof runManualStage>[0]["activate"]>();
      activate
        .mockImplementationOnce(async () => {
          profileSaved = true;
          return {
            ok: false,
            status: "format",
            error: `Your sign-in is saved. ${MODEL_NOT_FOUND_USER_TEXT}`,
          };
        })
        .mockImplementationOnce(async ({ prompter }) => {
          await prompter?.confirm({ message: "Activate this saved sign-in?" });
          return { ok: true, modelRef: alternateModelRef, lines: ["Connected"], latencyMs: 1 };
        });
      const refreshSavedCandidates = vi.fn(async () => (profileSaved ? [savedCandidate] : []));
      const choices = [alreadySaved ? "detected-ai" : "fixture", "detected-ai", "detected-ai"];
      const prompter = createWizardPrompter();
      vi.mocked(prompter.confirm).mockResolvedValue(true);
      vi.mocked(prompter.text).mockImplementationOnce(async ({ navigation }) => {
        expect(navigation?.canGoBack).toBe(true);
        throw new WizardNavigationError("back");
      });
      vi.mocked(prompter.text).mockImplementation(async ({ initialValue, validate, sensitive }) => {
        expect(activate).toHaveBeenCalledTimes(1);
        expect(initialValue).toBe("previously-selected");
        expect(sensitive).not.toBe(true);
        expect(validate?.("  ")).toBeTruthy();
        expect(validate?.("@other:profile")).toBeTruthy();
        expect(validate?.("alternate@other:profile")).toBeTruthy();
        expect(validate?.("team/alternate@20261124")).toBeUndefined();
        return " team/alternate@20261124 ";
      });
      vi.mocked(prompter.select).mockImplementation(
        async <T>({ options }: WizardSelectParams<T>) => {
          const expected = choices.shift();
          const choice = options.find((option) => option.value === expected);
          if (!choice) {
            throw new Error("Picker did not offer " + expected);
          }
          return choice.value;
        },
      );
      const params = {
        detection,
        refreshSavedCandidates,
        config: {},
        workspace: detection.workspace,
        runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() as never },
        prompter,
        activate,
      };
      await expect(runManualStage(params)).resolves.toContain("Connected");
      expect(prompter.note).toHaveBeenCalledOnce();
      expect(prompter.note).toHaveBeenCalledWith(
        expect.stringContaining(
          'Your sign-in is saved. This model was not found. To try another model with a saved sign-in, choose "Detected on this machine" below.',
        ),
        expect.any(String),
      );
      expect(refreshSavedCandidates).toHaveBeenCalledTimes(alreadySaved ? 0 : 1);
      expect(activate).toHaveBeenCalledTimes(2);
      expect(activate).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining(
          alreadySaved
            ? { kind: savedKind, modelRef }
            : { kind: "provider-auth", authChoice: "fixture-api-key" },
        ),
      );
      expect(activate).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ kind: savedKind, modelRef: alternateModelRef }),
      );
      expect(activate.mock.calls[1]?.[0].authChoice).toBeUndefined();
      expect(prompter.text).toHaveBeenCalledTimes(2);
      expect(prompter.confirm).toHaveBeenCalledWith(
        expect.objectContaining({ navigation: expect.objectContaining({ canGoBack: false }) }),
      );
    },
  );
  it.each([
    { name: "discovery is off", saved: undefined },
    { name: "no sign-in was saved", saved: [] },
    { name: "the saved entry keeps a fixed model", saved: [{ modelTarget: "utility" as const }] },
  ])("keeps the original failure text when $name", async ({ saved }) => {
    const modelRef = "fixture/default";
    const prompter = createWizardPrompter({}, { selectValues: ["fixture", "skip"] });
    await expect(
      runManualStage({
        detection: {
          candidates: [],
          unavailableCandidates: [],
          manualProviders: [],
          authOptions: [],
          recommendedInstalls: [],
          workspace: "/tmp/fixture-workspace",
          setupComplete: false,
        },
        ...(saved
          ? {
              refreshSavedCandidates: async () =>
                saved.map((entry) => ({
                  kind: "saved-auth:fixture%3Asetup" as const,
                  modelRef,
                  label: "Saved fixture sign-in",
                  detail: modelRef,
                  recommended: false,
                  credentials: true,
                  ...entry,
                })),
            }
          : {}),
        config: {},
        workspace: "/tmp/fixture-workspace",
        runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() as never },
        prompter,
        activate: async () => ({ ok: false, status: "format", error: MODEL_NOT_FOUND_USER_TEXT }),
      }),
    ).resolves.toBeNull();
    expect(prompter.note).toHaveBeenCalledOnce();
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining(MODEL_NOT_FOUND_USER_TEXT),
      expect.any(String),
    );
  });
  it("offers an install-catalog provider before its manifest is installed", async () => {
    const activate = vi.fn(async () => ({
      ok: true as const,
      lines: ["Connected"],
      latencyMs: 1,
      modelRef: "fixture/default",
    }));
    const prompter = createWizardPrompter({}, { selectValues: ["fixture"] });
    vi.mocked(prompter.select).mockImplementationOnce(
      async <T>({ options }: WizardSelectParams<T>): Promise<T> => {
        const provider = options.find((option) => option.value === "fixture");
        expect(provider).toBeDefined();
        if (!provider) {
          throw new Error("The official install-catalog provider is missing.");
        }
        return provider.value;
      },
    );
    await expect(
      runManualStage({
        detection: {
          candidates: [],
          unavailableCandidates: [],
          manualProviders: [],
          authOptions: [],
          recommendedInstalls: [],
          workspace: "/tmp/fixture-workspace",
          setupComplete: false,
        },
        config: {},
        workspace: "/tmp/fixture-workspace",
        runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() as never },
        prompter,
        activate,
      }),
    ).resolves.toContain("Connected");
    expect(activate).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "provider-auth", authChoice: "fixture-api-key" }),
    );
  });

  it("allows back on the first provider question but not after saving a sign-in", async () => {
    const activate = vi.fn<Parameters<typeof runManualStage>[0]["activate"]>();
    activate
      .mockImplementationOnce(async ({ prompter: stepPrompter }) => {
        if (!stepPrompter) {
          throw new Error("provider setup needs a prompter");
        }
        await stepPrompter.text({ message: "Paste the sign-in page address" });
        throw new Error("unreachable");
      })
      .mockImplementationOnce(async ({ beforePersistentEffect, prompter: stepPrompter }) => {
        await beforePersistentEffect?.();
        await stepPrompter?.confirm({ message: "Activate this saved sign-in?" });
        return { ok: true, lines: ["Connected"], latencyMs: 1, modelRef: "fixture/default" };
      });
    const prompter = createWizardPrompter({}, { selectValues: ["fixture", "fixture"] });
    vi.mocked(prompter.confirm).mockResolvedValue(true);
    vi.mocked(prompter.text).mockImplementation(async ({ navigation }) => {
      if (navigation?.canGoBack) {
        throw new WizardNavigationError("back");
      }
      return "pasted";
    });
    await expect(
      runManualStage({
        detection: {
          candidates: [],
          unavailableCandidates: [],
          manualProviders: [],
          authOptions: [],
          recommendedInstalls: [],
          workspace: "/tmp/fixture-workspace",
          setupComplete: false,
        },
        config: {},
        workspace: "/tmp/fixture-workspace",
        runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() as never },
        prompter,
        activate,
      }),
    ).resolves.toContain("Connected");
    expect(activate).toHaveBeenCalledTimes(2);
    expect(prompter.select).toHaveBeenCalledTimes(2);
    expect(prompter.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ navigation: expect.objectContaining({ canGoBack: false }) }),
    );
    expect(prompter.note).not.toHaveBeenCalled();
  });

  describe("without AI on this computer", () => {
    function start(
      selectValues: string[],
      candidates: Parameters<typeof runManualStage>[0]["detection"]["candidates"] = [],
      freeStart?: string,
      mayLookAround = true,
    ) {
      const prompter = createWizardPrompter({}, { selectValues });
      const activate = vi.fn<Parameters<typeof runManualStage>[0]["activate"]>();
      // An older account that may cost money. A free start must never fall back to it.
      const refreshSavedCandidates = vi.fn(async (): Promise<SetupInferenceCandidate[]> => [
        {
          kind: "saved-auth:fixture%3Aolder" as const,
          modelRef: "fixture/paid",
          label: "Saved fixture sign-in",
          detail: "fixture/paid",
          recommended: false,
          credentials: true,
        },
      ]);
      const findSavedFreeStart = vi.fn<
        NonNullable<Parameters<typeof runManualStage>[0]["findSavedFreeStart"]>
      >(async () => undefined);
      const run = () =>
        runManualStage({
          detection: {
            candidates,
            unavailableCandidates: [],
            manualProviders: [{ id: "fixture-api-key", label: "Fixture API key" }],
            authOptions: [
              ...(freeStart
                ? [
                    {
                      id: "other-free",
                      label: "Other free models",
                      kind: "oauth" as const,
                      featured: true,
                      free: true as const,
                    },
                  ]
                : []),
              {
                id: "fixture-free",
                label: "Fixture free models",
                groupLabel: "Fixture",
                kind: "oauth",
                featured: false,
                free: true,
              },
              {
                id: "gateway-account-key",
                label: "Gateway account ID and key",
                kind: "install",
                featured: false,
              },
            ],
            prepareOptions: [{ id: "fixture-local", label: "Fixture local" }],
            recommendedInstalls: ["fixture-local", "fixture-cli"].map((id) => ({
              id,
              label: id,
              hint: "Fixture tool",
              website: `https://${id}.example/`,
              icon: `https://${id}.example/icon.png`,
            })),
            workspace: "/tmp/fixture-workspace",
            setupComplete: false,
          },
          freeStart,
          findSavedFreeStart,
          ...(mayLookAround ? { refreshSavedCandidates } : {}),
          config: {},
          workspace: "/tmp/fixture-workspace",
          runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() as never },
          prompter,
          activate,
        });
      const questions = () => vi.mocked(prompter.select).mock.calls.map(([call]) => call.message);
      return { prompter, activate, findSavedFreeStart, refreshSavedCandidates, run, questions };
    }
    const question = "Do you already pay for an AI subscription?";
    const connected = {
      ok: true as const,
      lines: ["Connected"],
      latencyMs: 1,
      modelRef: "fixture/model:free",
    };

    const saved = { kind: "saved-auth:fixture%3Afree" } as const;
    const signIn = { kind: "provider-auth", authChoice: "fixture-free" } as const;
    const again = "You already signed in to Fixture. How do you want to continue?";
    it.each([
      ["the saved account", "rate_limit", ["saved"], saved],
      ["a different account", "rate_limit", ["new"], signIn],
      ["a new sign-in when the account was refused", "auth", [], signIn],
    ] as const)("starts free, then tries %s", async (_case, status, answer, retry) => {
      const h = start(["free", "free", ...answer]);
      h.activate
        .mockImplementationOnce(async () => {
          h.findSavedFreeStart.mockResolvedValue(saved.kind);
          return { ok: false, status, error: "Daily limit reached." };
        })
        .mockResolvedValueOnce(connected);
      await expect(h.run()).resolves.toContain("Connected");
      expect(h.questions()).toEqual([question, question, ...answer.map(() => again)]);
      expect(vi.mocked(h.prompter.select).mock.calls[1]?.[0].initialValue).toBe("free");
      expect(h.activate).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ kind: "provider-auth", authChoice: "fixture-free" }),
      );
      expect(h.activate).toHaveBeenNthCalledWith(2, expect.objectContaining(retry));
      const notes = vi.mocked(h.prompter.note).mock.calls.map(([message]) => message);
      expect(notes[0]).toContain("daily limit");
      expect(notes[0]).toContain("training");
      expect(notes[1]).toContain("Fixture free models");
      expect(notes[1]).toContain("Daily limit reached.");
    });

    const savedCandidate = {
      ...saved,
      modelRef: "fixture/free",
      label: "Saved fixture sign-in",
      detail: "Verify this saved sign-in to use it.",
      recommended: false,
      credentials: true,
      free: true as const,
    };
    it("keeps a free sign-in from an earlier run on its free model", async () => {
      const h = start(["detected-ai", "detected-ai"], [savedCandidate]);
      h.activate
        .mockResolvedValueOnce({ ok: false, status: "rate_limit", error: "Daily limit reached." })
        .mockResolvedValueOnce(connected);
      await expect(h.run()).resolves.toContain("Connected");
      expect(h.prompter.text).not.toHaveBeenCalled();
      expect(h.activate).toHaveBeenCalledTimes(2);
      expect(h.activate).toHaveBeenLastCalledWith(expect.objectContaining(saved));
    });

    it("stays on the free model after another provider failed in between", async () => {
      const h = start(["free", "api-key", "fixture", "listed", "saved"]);
      h.refreshSavedCandidates.mockResolvedValue([savedCandidate]);
      h.activate
        .mockImplementationOnce(async () => {
          h.findSavedFreeStart.mockResolvedValue(saved.kind);
          return { ok: false, status: "rate_limit", error: "Daily limit reached." };
        })
        .mockResolvedValueOnce({ ok: false, status: "auth", error: "Wrong key." })
        .mockResolvedValueOnce(connected);
      await expect(h.run()).resolves.toContain("Connected");
      expect(h.prompter.text).not.toHaveBeenCalled();
      expect(h.activate).toHaveBeenLastCalledWith(expect.objectContaining(saved));
    });

    it("starts free with the provider named on the command line, then asks", async () => {
      // A detected paid connection must not replace the choice the person already made.
      const paid = { ...savedCandidate, kind: "existing-model" as const, modelRef: "fixture/paid" };
      const h = start(["free"], [{ ...paid, free: undefined }], "fixture-free");
      h.activate
        .mockResolvedValueOnce({ ok: false, status: "rate_limit", error: "Daily limit reached." })
        .mockResolvedValueOnce(connected);
      await expect(h.run()).resolves.toContain("Connected");
      expect(h.questions()).toEqual([question]);
      expect(vi.mocked(h.prompter.note).mock.calls[0]?.[0]).toContain("training");
      expect(h.activate).toHaveBeenNthCalledWith(1, expect.objectContaining(signIn));
      expect(h.activate).toHaveBeenNthCalledWith(2, expect.objectContaining(signIn));
    });

    it.each([
      ["reuses", "saved", saved, []],
      ["replaces", "new", signIn, [expect.stringContaining("training")]],
    ] as const)(
      "%s the account an earlier run saved for the command-line choice",
      async (_case, answer, activation, notes) => {
        const h = start([answer], [savedCandidate], "fixture-free");
        h.findSavedFreeStart.mockResolvedValue(saved.kind);
        h.activate.mockResolvedValueOnce(connected);
        await expect(h.run()).resolves.toContain("Connected");
        expect(h.findSavedFreeStart).toHaveBeenCalledWith("fixture-free");
        expect(h.questions()).toEqual([again]);
        expect(vi.mocked(h.prompter.note).mock.calls.map(([message]) => message)).toEqual(notes);
        expect(h.activate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(activation));
      },
    );

    it.each([
      ["offers the account this run saved", true, [question, again], saved],
      ["never offers an earlier account", false, [question], signIn],
    ] as const)("after a declined look around %s", async (_case, savedNow, asked, retry) => {
      const h = start(["free", "saved"], [], "fixture-free", false);
      h.findSavedFreeStart.mockResolvedValue(saved.kind);
      h.activate
        .mockImplementationOnce(async ({ onCredentialSaved }) => {
          if (savedNow) {
            onCredentialSaved?.();
          }
          return { ok: false, status: "unavailable", error: "The check failed." };
        })
        .mockResolvedValueOnce(connected);
      await expect(h.run()).resolves.toContain("Connected");
      expect(h.questions()).toEqual(asked);
      expect(h.activate).toHaveBeenNthCalledWith(1, expect.objectContaining(signIn));
      expect(h.activate).toHaveBeenNthCalledWith(2, expect.objectContaining(retry));
    });

    it.each([
      ["only saved sign-in was refused", { ...savedCandidate, credentials: false }],
      [
        "installed tool has no sign-in",
        { ...savedCandidate, kind: "codex-cli", free: undefined, credentials: false },
      ],
      [
        "only connection found is a utility model",
        { ...savedCandidate, free: undefined, modelTarget: "utility" },
      ],
    ] as const)("still asks when the %s", async (_case, candidate) => {
      const h = start(["free"], [candidate]);
      h.activate.mockResolvedValueOnce(connected);
      await expect(h.run()).resolves.toContain("Connected");
      expect(h.questions()).toEqual([question]);
      expect(h.activate).toHaveBeenCalledWith(expect.objectContaining(signIn));
    });

    it("lists providers only after the person says they have one", async () => {
      const h = start(["api-key", "fixture"]);
      h.activate.mockResolvedValueOnce(connected);
      await expect(h.run()).resolves.toContain("Connected");
      expect(h.questions()).toEqual([question, expect.stringContaining("Model/auth provider")]);
      expect(h.activate).toHaveBeenCalledWith(
        expect.objectContaining({ authChoice: "fixture-api-key" }),
      );
    });

    it.each(["api-key", "local"])(
      "keeps the %s choice when backing out of the provider list",
      async (choice) => {
        const h = start(["skip"]);
        vi.mocked(h.prompter.select)
          .mockResolvedValueOnce(choice)
          .mockRejectedValueOnce(new WizardNavigationError("back"));
        await expect(h.run()).resolves.toBeNull();
        expect(h.questions()).toEqual([
          question,
          expect.stringContaining("Model/auth provider"),
          question,
        ]);
        expect(vi.mocked(h.prompter.select).mock.calls[2]?.[0].initialValue).toBe(choice);
        expect(h.activate).not.toHaveBeenCalled();
      },
    );

    it("keeps providers that ask for more than an API key", async () => {
      const h = start(["api-key", "gateway"]);
      h.activate.mockResolvedValueOnce(connected);
      await expect(h.run()).resolves.toContain("Connected");
      expect(h.activate).toHaveBeenCalledWith(
        expect.objectContaining({ authChoice: "gateway-account-key" }),
      );
    });

    it("explains the free start also when it is picked from the provider list", async () => {
      const h = start(["subscription", "listed", "free", "saved"]);
      h.activate
        .mockImplementationOnce(async () => {
          h.findSavedFreeStart.mockResolvedValue(saved.kind);
          return { ok: false, status: "rate_limit", error: "Daily limit reached." };
        })
        .mockResolvedValueOnce(connected);
      await expect(h.run()).resolves.toContain("Connected");
      const notes = vi.mocked(h.prompter.note).mock.calls.map(([message]) => message);
      expect(notes.filter((message) => message.includes("training"))).toHaveLength(1);
      expect(h.activate).toHaveBeenNthCalledWith(2, expect.objectContaining(saved));
    });

    it.each([
      ["subscription", "fixture-cli", "fixture-local"],
      ["local", "fixture-local", "fixture-cli"],
    ])("suggests only the tools that fit %s", async (answer, suggested, other) => {
      const h = start([answer, "skip"]);
      await expect(h.run()).resolves.toBeNull();
      const notes = vi.mocked(h.prompter.note).mock.calls.map(([message]) => message);
      expect(notes).toEqual([expect.stringContaining(suggested)]);
      expect(notes[0]).not.toContain(other);
    });

    it("leaves setup without AI when skipped", async () => {
      const h = start(["skip"]);
      await expect(h.run()).resolves.toBeNull();
      expect(h.activate).not.toHaveBeenCalled();
    });
  });
});
