import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareThinkingAttemptFixture } from "../model-profile-thinking.test-support.js";
import { resolveExtraParams } from "./extra-params.js";
import { createRunEntryCandidatePlanner } from "./run-entry-runtime.js";

const requested = { provider: "openai", model: "gpt-5.4" };

function planner(
  cfg: OpenClawConfig,
  sessionEntry?: Parameters<typeof createRunEntryCandidatePlanner>[0]["sessionEntry"],
) {
  return createRunEntryCandidatePlanner({ cfg, requested, agentId: "main", sessionEntry });
}

describe("central candidate planner profile selection", () => {
  it.each(["glm-5.2", "GLM-5.2"])(
    "preserves named thinking through the admitted wire row for %s",
    async (modelId) => {
      const { resolveAttemptThinkLevel } = await import("./run/runtime-resolution.js");
      const provider = "zai";
      const cfg = { agents: { defaults: { modelProfile: "openclaw/zai-glm-5-3" } } };
      const row = { provider, id: "glm-5.2", reasoning: true };
      const plan = createRunEntryCandidatePlanner({
        cfg,
        requested: { provider, model: modelId },
        agentId: "main",
        thinking: { catalog: [row] },
      });
      const result = await plan(provider, modelId, "openclaw");
      expect(result.preparedModelProfile?.modelProfile.resolved).toMatchObject({
        profileId: "openclaw/zai-glm-5-3",
        context: { canonicalModelId: modelId, wireModelId: row.id },
      });
      const input = {
        config: cfg,
        provider,
        modelId,
        model: row,
        agentRuntime: "openclaw",
        preparedModelProfile: result.preparedModelProfile,
      };
      expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(input))).toBe("max");
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({ ...input, admittedLevel: result.thinkLevel }),
        ),
      ).toBe("max");
      expect(
        resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...input, requested: "low" })),
      ).toBe("low");
      expect(result.thinkLevel).toBe("max");
    },
  );

  it("restores persistent after a fallback that only accepts a fixed effort", async () => {
    const fallback = { provider: "fixture", model: "fixed" };
    const plan = createRunEntryCandidatePlanner({
      cfg: {},
      requested,
      agentId: "main",
      thinking: {
        pinnedLevel: "persistent",
        catalog: [
          {
            provider: requested.provider,
            id: requested.model,
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            reasoning: true,
            compat: {
              thinkingLevels: ["medium", "persistent"],
              supportedReasoningEfforts: ["medium", "persistent"],
            },
          },
          {
            provider: fallback.provider,
            id: fallback.model,
            reasoning: true,
            compat: { thinkingLevels: ["low"], defaultThinkingLevel: "low" },
          },
        ],
      },
    });
    const selected = [];
    for (const { provider, model } of [requested, fallback, requested]) {
      const attempt = await plan(provider, model, "openclaw");
      expect(attempt.requestedThinkLevel).toBe("persistent");
      expect(attempt.thinkingExplicit).toBe(true);
      selected.push(attempt.thinkLevel);
    }
    expect(selected).toEqual(["persistent", "low", "persistent"]);
  });

  it("keeps automatic provider policy without configured selection", async () => {
    const result = await planner({})(requested.provider, requested.model, "openclaw");
    expect(result.preparedModelProfile).toBeDefined();
    expect(result.preparedModelProfile?.modelProfile.resolved.selection.source).toBe("class");
  });

  it("reselects policy and transport defaults when a fallback keeps the same model id", async () => {
    const plan = planner({});
    const modelId = requested.model;
    const defaults = { parallel_tool_calls: true, text_verbosity: "low" };
    for (const [provider, profileId, expected] of [
      ["openai", "openclaw/openai-gpt-5", defaults],
      ["azure-openai-responses", "openclaw/gpt-5", undefined],
      ["openai", "openclaw/openai-gpt-5", defaults],
    ] as const) {
      const { preparedModelProfile: prepared } = await plan(provider, modelId, "openclaw");
      expect(prepared?.modelProfile.resolved).toMatchObject({
        profileId,
        context: { providerId: provider, canonicalModelId: modelId },
      });
      expect(
        resolveExtraParams({
          cfg: {},
          provider,
          modelId,
          modelProfile: prepared?.modelProfile,
          profilePolicy: prepared?.policy,
        }),
      ).toEqual(expected);
    }
  });

  it("uses the refreshed total without displacing the exact model profile", async () => {
    const target = { provider: "zai", model: "glm-5.2" };
    const row = { provider: target.provider, id: target.model, contextWindow: 128_000 };
    const input = { cfg: {}, requested: target, agentId: "main" };
    const plan = createRunEntryCandidatePlanner({ ...input, thinking: { catalog: [row] } });
    const initial = await plan(target.provider, target.model, "openclaw");
    expect(initial.preparedModelProfile?.modelProfile.resolved).toMatchObject({
      profileId: "openclaw/zai-glm-5-2",
      selection: { source: "model" },
    });
    expect(initial.preparedModelProfile?.modelProfile.resolved.context).not.toHaveProperty(
      "modelSizeClass",
    );
    const refresh = createRunEntryCandidatePlanner({
      ...input,
      thinking: {
        catalog: [row],
        pinnedLevel: "high",
        preparedModelProfile: initial.preparedModelProfile,
        loadCatalog: async () => [{ ...row, parameterCount: 20_000_000_001 }],
      },
    });
    const next = await refresh(target.provider, target.model, "openclaw");
    expect(next.preparedModelProfile).not.toBe(initial.preparedModelProfile);
    expect(next.preparedModelProfile?.modelProfile.resolved).toMatchObject({
      profileId: "openclaw/zai-glm-5-2",
      selection: { source: "model" },
      context: { modelSizeClass: "medium" },
    });
  });

  it("honors configured selection and reuses the unchanged prepared profile", async () => {
    const plan = planner({ agents: { defaults: { modelProfile: "openclaw/base" } } });
    const first = await plan(requested.provider, requested.model, "openclaw");
    const second = await plan(requested.provider, requested.model, "openclaw");
    expect(first.preparedModelProfile?.modelProfile.resolved.profileId).toBe("openclaw/base");
    expect(first.preparedModelProfile?.modelProfile.resolved.selection.source).toBe(
      "defaults-explicit",
    );
    expect(second.preparedModelProfile).toBe(first.preparedModelProfile);
  });

  it("lets agent auto mask a named default", async () => {
    const plan = planner({
      agents: {
        defaults: { modelProfile: "openclaw/base" },
        entries: { main: { modelProfile: "auto" } },
      },
    });
    const result = await plan(requested.provider, requested.model, "openclaw");
    const automatic = await planner({})(requested.provider, requested.model, "openclaw");
    expect(result.preparedModelProfile?.modelProfile.resolved.profileId).toBe(
      automatic.preparedModelProfile?.modelProfile.resolved.profileId,
    );
    expect(result.preparedModelProfile?.modelProfile.resolved.profileId).not.toBe("openclaw/base");
    expect(result.preparedModelProfile?.modelProfile.resolved.selection.source).toBe("class");
  });

  it("defers a profile that does not apply until concrete routing", async () => {
    const result = await planner({
      agents: { defaults: { modelProfile: "openclaw/google-gemini-3-5-flash" } },
    })(requested.provider, requested.model, "openclaw");
    expect(result.preparedModelProfile).toBeUndefined();
  });

  it("defers pinned native preparation", async () => {
    const result = await planner(
      { agents: { defaults: { modelProfile: "openclaw/base" } } },
      { agentHarnessId: "codex", modelSelectionLocked: true },
    )(requested.provider, requested.model, "openclaw");
    expect(result.preparedModelProfile).toBeUndefined();
  });

  it.each([
    { agentHarnessId: "codex" },
    { agentHarnessId: "codex", modelSelectionLocked: true, pluginOwnerId: "plugin" },
  ])("does not pin an unlocked or plugin-owned session: %o", async (sessionEntry) => {
    const result = await planner(
      { agents: { defaults: { modelProfile: "openclaw/base" } } },
      sessionEntry,
    )(requested.provider, requested.model, "openclaw");
    expect(result.preparedModelProfile?.modelProfile.resolved.profileId).toBe("openclaw/base");
  });

  it("does not defer an unknown profile error", async () => {
    await expect(
      planner({ agents: { defaults: { modelProfile: "unknown/missing" } } })(
        requested.provider,
        requested.model,
        "openclaw",
      ),
    ).rejects.toThrow("Unknown profile: unknown/missing");
  });

  it("marks thinkingTurnExplicit only for the selected model when set for this turn", async () => {
    const fallback = { provider: "acp-antigravity", model: "gemini-4-neon" };
    const turnExplicitPlan = createRunEntryCandidatePlanner({
      cfg: {},
      requested,
      agentId: "main",
      thinking: {
        pinnedLevel: "off",
        selected: {
          provider: requested.provider,
          model: requested.model,
          level: "off",
          explicit: true,
          turnExplicit: true,
        },
      },
    });
    expect(
      (await turnExplicitPlan(requested.provider, requested.model, "openclaw"))
        .thinkingTurnExplicit,
    ).toBe(true);
    expect(
      (await turnExplicitPlan(fallback.provider, fallback.model, "acp-antigravity"))
        .thinkingTurnExplicit,
    ).toBe(false);

    const sessionExplicitPlan = createRunEntryCandidatePlanner({
      cfg: {},
      requested,
      agentId: "main",
      thinking: {
        pinnedLevel: "off",
        selected: {
          provider: requested.provider,
          model: requested.model,
          level: "off",
          explicit: true,
          turnExplicit: false,
        },
      },
    });
    expect(
      (await sessionExplicitPlan(requested.provider, requested.model, "openclaw"))
        .thinkingTurnExplicit,
    ).toBe(false);

    const unselectedPlan = createRunEntryCandidatePlanner({
      cfg: {},
      requested,
      agentId: "main",
      thinking: { pinnedLevel: "off" },
    });
    expect(
      (await unselectedPlan(fallback.provider, fallback.model, "acp-antigravity"))
        .thinkingTurnExplicit,
    ).toBe(false);
  });
});
