import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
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
      const { resolveInitialThinkLevel } = await import("./run/runtime-resolution.js");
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
      expect(resolveInitialThinkLevel(input)).toBe("max");
      expect(resolveInitialThinkLevel({ ...input, requested: "low" })).toBe("low");
      expect(result.thinkLevel).toBe("max");
    },
  );

  it("keeps automatic provider policy without configured selection", async () => {
    const result = await planner({})(requested.provider, requested.model, "openclaw");
    expect(result.preparedModelProfile).toBeDefined();
    expect(result.preparedModelProfile?.modelProfile.resolved.selection.source).toBe("class");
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
});
