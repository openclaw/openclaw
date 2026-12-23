import { beforeEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { prepareOperatorModelPolicy } from "../agents/operator-model-policy.js";
import { mockPublishedUtilityModel } from "../agents/test-helpers/published-utility-model.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { completeComposerPrediction } from "./composer-prediction-completion.js";

const { completion, route } = vi.hoisted(() => ({ completion: vi.fn(), route: vi.fn() }));
// mock-isolation: Model-selection tests must not initialize inference runtimes or credential owners.
vi.mock("../agents/isolated-completion.js", () => ({ runIsolatedCompletion: completion }));
// mock-isolation: Fixture routes must not discover real CLI backends or process-wide model auth.
vi.mock("../agents/isolated-completion-route.js", () => ({
  resolveIsolatedCompletionProvider: (selection: {
    provider: string;
    agentHarnessRuntimeOverride?: string;
  }) => ({ provider: selection.provider, runtimeOverride: selection.agentHarnessRuntimeOverride }),
  resolveIsolatedCompletionRoute: route,
}));

const defaults = { model: "example/default", utilityModel: "example/small" };
const modelWithFallbacks = (primary: string, ...fallbacks: string[]) => ({ primary, fallbacks });
const runtime = (selectedHarnessId: string) => ({ selection: { selectedHarnessId } });
function input(
  choice: "utility" | "default" | "conversation",
  models: NonNullable<OpenClawConfig["agents"]>["defaults"] = defaults,
) {
  return {
    cfg: { agents: { defaults: models } },
    agentId: "main",
    sessionKey: "agent:main:prediction",
    choice,
    entry: {
      sessionId: "s",
      updatedAt: 1,
      providerOverride: "example",
      modelOverride: "conversation",
      authProfileOverride: "profile:chosen",
    },
    conversation: '[{"role":"user","text":"Keep the current constraints."}]',
    assertCurrent: vi.fn(),
  };
}
beforeEach(() => {
  completion.mockReset().mockResolvedValue({ text: "What should I check next?" });
  route.mockReset().mockResolvedValue(runtime("openclaw"));
});

it.each([
  [undefined, "example", "conversation", "profile:chosen"],
  ["example/small@service", "example", "small", "service"],
  ["external/small@external:utility", "external", "small", "external:utility"],
  [{ fallbacks: ["external/small"] }, "external", "small", undefined],
])(
  "keeps the correct utility prediction account and runtime: %j",
  async (utilityModel, provider, model, authProfileId) => {
    const params = input("utility", { model: "primary/chat", utilityModel });
    mockPublishedUtilityModel("example", "conversation", "profile:chosen");
    const entry = { ...params.entry, agentRuntimeOverride: "claude-cli" };
    await completeComposerPrediction({ ...params, entry });
    const expected = { provider, model, authProfileId };
    expect(route).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...expected, explicitRuntimeOverride: undefined }),
    );
    expect(completion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...expected, agentHarnessRuntimeOverride: "openclaw" }),
    );
  },
);

it("inherits the pinned account for an unprofiled same-provider utility route", async () => {
  const params = input("utility", { model: "primary/chat", utilityModel: "local/small" });
  const entry = {
    ...params.entry,
    providerOverride: "local",
    modelOverride: "chat",
    authProfileOverride: "local:session",
  };
  await completeComposerPrediction({ ...params, entry });
  expect(completion).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      provider: "local",
      model: "small",
      authProfileId: "local:session",
    }),
  );
});

it("prepares the permitted fallback on the session account before predicting", async () => {
  const params = input("utility", {
    model: "primary/chat",
    utilityModel: { fallbacks: ["denied/small", "example/spare"] },
  });
  const operatorAuthority = createTestOperatorAuthority({
    profileId: "owner",
    scopes: ["operator.write"],
    modelPolicy: prepareOperatorModelPolicy({
      cfg: params.cfg,
      policy: { sourceAgent: "main", allow: ["example/spare"] },
      manifestPlugins: [],
    }),
  });
  await completeComposerPrediction({ ...params, operatorAuthority });
  expect(completion).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      provider: "example",
      model: "spare",
      authProfileId: "profile:chosen",
    }),
  );
});

it.each([
  ["utility", "small"],
  ["default", "default"],
  ["conversation", "conversation"],
] as const)("selects the %s model", async (choice, model) => {
  const params = input(choice);
  expect(await completeComposerPrediction(params)).toBe("What should I check next?");
  expect(completion).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      provider: "example",
      model,
      purpose: "composer-prediction",
      thinkLevel: "low",
      answerTokenBudget: 160,
      timeoutMs: 8_000,
      prompt: params.conversation,
      agentHarnessRuntimeOverride: "openclaw",
      systemPrompt: expect.stringMatching(/\S/),
      authProfileId: choice === "default" ? undefined : "profile:chosen",
    }),
  );
});

it.each([
  [{ ...defaults, utilityModel: "" }, "openclaw", "No utility model"],
  [defaults, "agentsapi", "tool-free"],
] as const)("rejects %s via %s: %s", async (configuration, harness, error) => {
  route.mockResolvedValueOnce(runtime(harness));
  await expect(completeComposerPrediction(input("utility", configuration))).rejects.toThrow(error);
  expect(completion).not.toHaveBeenCalled();
});

it("returns to the pinned account when a utility retry returns to the session provider", async () => {
  const params = input("utility", {
    model: "agent/default",
    utilityModel: { primary: "other/small@other:service", fallbacks: ["example/spare"] },
  });
  completion.mockRejectedValueOnce(new Error("503 service unavailable"));
  await completeComposerPrediction(params);
  expect(completion.mock.calls.map(([call]) => [call.provider, call.authProfileId])).toEqual([
    ["other", "other:service"],
    ["example", "profile:chosen"],
  ]);
});

it("checks the zero-tool contract again for utility fallback runtimes", async () => {
  const params = input("utility", {
    model: modelWithFallbacks("example/default", "example/main-backup"),
    utilityModel: modelWithFallbacks("example/small", "example/service-tools", "example/backup"),
  });
  completion.mockRejectedValueOnce(new Error("503 service unavailable"));
  for (const harness of ["openclaw", "agentsapi", "openclaw"]) {
    route.mockResolvedValueOnce(runtime(harness));
  }

  expect(await completeComposerPrediction(params)).toBe("What should I check next?");
  expect(completion.mock.calls.map(([call]) => [call.model, call.purpose])).toEqual([
    ["small", "composer-prediction"],
    ["backup", "composer-prediction"],
  ]);
});

it.each(["NO_SUGGESTION", "", "x".repeat(501)])("does not retry unusable output", async (text) => {
  completion.mockResolvedValueOnce({ text });
  expect(await completeComposerPrediction(input("utility"))).toBeNull();
  expect(completion).toHaveBeenCalledOnce();
});
