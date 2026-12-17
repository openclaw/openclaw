import type { AgentProfileV2Resource } from "agentprofiles";
import { afterEach, expect, it, vi } from "vitest";

const profile: AgentProfileV2Resource = {
  apiVersion: "agentprofiles.io/v2",
  kind: "AgentProfile",
  metadata: { namespace: "fixture", name: "shared" },
  extends: "openclaw/base",
  appliesTo: { providers: ["fixture"], runtimes: ["embedded"], tasks: ["chat"] },
  spec: { common: { behavior: { chat: { defaults: { reasoning: { level: "low" } } } } } },
};

async function loadBuiltIn(second = profile) {
  vi.resetModules();
  vi.doMock(
    "../../src/agents/model-profiles/plugin-bindings.generated.js",
    async (importOriginal) => {
      const actual =
        await importOriginal<
          typeof import("../../src/agents/model-profiles/plugin-bindings.generated.js")
        >();
      const replacements = new Map([
        [actual.GOOGLE_GEMINI_3_5_FLASH_MODEL_PROFILE, profile],
        [actual.DEEPSEEK_V4_FLASH_MODEL_PROFILE, second],
      ]);
      return {
        ...actual,
        GOOGLE_GEMINI_3_5_FLASH_MODEL_PROFILE: profile,
        DEEPSEEK_V4_FLASH_MODEL_PROFILE: second,
        PLUGIN_MODEL_PROFILE_BINDINGS: actual.PLUGIN_MODEL_PROFILE_BINDINGS.map(
          ([resource, selector]) => [replacements.get(resource) ?? resource, selector] as const,
        ),
      };
    },
  );
  return import("../../src/agents/model-profiles/built-in.js");
}

afterEach(() => {
  vi.doUnmock("../../src/agents/model-profiles/plugin-bindings.generated.js");
  vi.resetModules();
});

it("resolves two exact bindings to one shared resource through the built-in registry", async () => {
  const before = structuredClone(profile);
  const { resolveBuiltInModelProfile } = await loadBuiltIn();
  for (const canonicalModelId of ["gemini-3.5-flash", "deepseek-v4-flash"]) {
    const context = {
      providerId: "fixture",
      canonicalModelId,
      runtime: "embedded",
      task: "chat" as const,
    };
    const { resolved } = resolveBuiltInModelProfile(context);
    expect(resolved.profileId).toBe("fixture/shared");
    expect(resolved.selection.source).toBe("model");
    expect(resolved.ancestry.map(({ profileId }) => profileId)).toEqual([
      "openclaw/base",
      "fixture/shared",
    ]);
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning?.level).toBe("low");
    expect(
      resolveBuiltInModelProfile({ ...context, canonicalModelId: `${canonicalModelId}-preview` })
        .resolved.profileId,
    ).toBe("openclaw/base");
    expect(
      resolveBuiltInModelProfile({ ...context, runtime: "native-fixture" }).resolved.profileId,
    ).toBe("openclaw/base");
  }
  expect(profile).toEqual(before);
});

it("rejects distinct resource objects sharing an ID instead of choosing one", async () => {
  await expect(loadBuiltIn(structuredClone(profile))).rejects.toThrow(
    "Duplicate profile: fixture/shared",
  );
});
