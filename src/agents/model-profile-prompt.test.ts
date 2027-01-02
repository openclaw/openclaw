import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  parseAgentProfileV2Yaml,
  prepareAgentProfileRegistryV2,
  resolveAgentProfileV2,
} from "agentprofiles";
import { describe, expect, it } from "vitest";
import { prepareModelProfilePrompt, resolveModelProfilePrompt } from "./model-profile-prompt.js";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import { BASE_MODEL_PROFILE_YAML } from "./model-profiles/base.generated.js";
import { resolveBuiltInModelProfile } from "./model-profiles/built-in.js";
import { GPT5_MODEL_PROFILE } from "./model-profiles/gpt-5.generated.js";
import {
  GPT5_BEHAVIOR_CONTRACT,
  GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY,
} from "./model-profiles/openai-personality.js";
import {
  GPT5_PROMPT_CLASS,
  resolveModelProfileClasses,
} from "./model-selection-profile-classes.js";
import { buildAgentHarnessBasePrompt } from "./system-prompt-harness-base.js";

const context = {
  providerId: "openai",
  canonicalModelId: "gpt-5.4",
  runtime: "embedded",
  task: "chat",
} as const;
const offConfig = { plugins: { entries: { openai: { config: { personality: "off" } } } } };

function resolveAuthoredPrompt(prompt: Record<string, unknown>) {
  return prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [
        parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML),
        GPT5_MODEL_PROFILE,
        {
          apiVersion: "agentprofiles.io/v2",
          kind: "AgentProfile",
          metadata: { namespace: "test", name: "authored" },
          extends: "openclaw/gpt-5",
          spec: { common: { behavior: { chat: { prompt } } } },
        },
      ],
      bindings: [],
    },
    { fallbackProfileId: "openclaw/base" },
  )(context, { agent: "test/authored" });
}

describe("model profile prompt projection", () => {
  it.each([
    [
      "anthropic",
      "claude-opus-5-5",
      "anthropic-opus-5-5",
      "medium",
      "Wait for the tool result before using it in another call.",
    ],
    [
      "google",
      "gemini-3.8-flash",
      "google-gemini-3-8-flash",
      "medium",
      "Pass native arrays and objects where the schema requires them; keep string fields as strings.",
    ],
    [
      "qwen",
      "qwen3.8-max",
      "qwen-3-8-max",
      "xhigh",
      "Use the native tool call, not a text imitation.",
    ],
    [
      "qwen-token-plan",
      "qwen3.8-max",
      "qwen-token-plan-qwen-3-8-max",
      "xhigh",
      "Use the native tool call, not a text imitation.",
    ],
  ])(
    "renders the %s/%s tool guidance once without changing reasoning",
    (providerId, canonicalModelId, name, level, phrase) => {
      const { resolved } = resolveBuiltInModelProfile({
        ...context,
        providerId,
        canonicalModelId,
        classes: providerId === "anthropic" ? ["openclaw:anthropic-opus-5-5"] : [],
      });
      const prompt = prepareModelProfilePrompt(resolved);
      expect(prompt.origins.instructions).toBe(`openclaw/${name}`);
      expect(resolved.common?.behavior?.chat?.defaults?.reasoning?.level).toBe(level);
      const rendered = buildAgentHarnessBasePrompt({
        toolNames: ["exec"],
        promptContribution: prompt.contribution,
      });
      expect(prompt.contribution?.stablePrefix).toBe(phrase);
      expect(rendered.split(phrase)).toHaveLength(2);
    },
  );

  it("preserves supplied host classes and appends the matched model class without mutation", () => {
    const classes = Object.freeze(["caller-class", GPT5_PROMPT_CLASS]);
    expect(resolveModelProfileClasses(" outer/vendor:GPT-5.8-preview ", classes)).toEqual([
      "caller-class",
      GPT5_PROMPT_CLASS,
      GPT5_PROMPT_CLASS,
    ]);
    expect(classes).toEqual(["caller-class", GPT5_PROMPT_CLASS]);
    expect(resolveModelProfileClasses("notgpt-5.4", classes)).toBe(classes);
    expect(resolveModelProfileClasses(undefined, undefined)).toBeUndefined();
  });

  it("owns the exact legacy prompt bytes in the YAML profile", () => {
    for (const [text, bytes, digest] of [
      [
        GPT5_BEHAVIOR_CONTRACT,
        1352,
        "6a9e3320e15d6d58960e695dc21aae290a69a7af0301d18de3cbd2e371cb8800",
      ],
      [
        GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY,
        652,
        "422408d5a57f46c94354f8cdc86e2ea2ca562179e8ba430985709bac29738ba3",
      ],
    ] as const) {
      expect(Buffer.byteLength(text)).toBe(bytes);
      expect(createHash("sha256").update(text).digest("hex")).toBe(digest);
    }
  });

  it("resolves the authored GPT prompt in a foreign harness without an OpenClaw owner adapter", () => {
    const profiles = ["base", "gpt-5"].map((name) =>
      parseAgentProfileV2Yaml(
        readFileSync(new URL(`./model-profiles/${name}.yml`, import.meta.url), "utf8"),
      ),
    );
    const original = structuredClone(profiles);
    const resolved = resolveAgentProfileV2(
      prepareAgentProfileRegistryV2({ schemaVersion: 2, profiles, bindings: [] }),
      { ...context, runtime: "foreign" },
      {
        fallbackProfileId: "openclaw/base",
        explicit: { profileId: "openclaw/gpt-5", source: "agent-explicit" },
      },
    );
    expect(resolved.ancestry.map(({ profileId }) => profileId)).toEqual([
      "openclaw/base",
      "openclaw/gpt-5",
    ]);
    expect(resolved.requiredOwners).toEqual([]);
    expect(resolved.ownerSections).toMatchObject([
      { profileId: "openclaw/base", namespace: "openclaw.ai", origin: { kind: "base" } },
    ]);
    expect(resolved.common?.behavior?.chat?.prompt).toEqual({
      instructions: { text: GPT5_BEHAVIOR_CONTRACT },
      sectionReplacements: { interaction_style: { text: GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY } },
    });
    expect(resolved.origins["/behavior/chat/prompt/instructions"]).toMatchObject({
      profileId: "openclaw/gpt-5",
      inherited: false,
    });
    expect(profiles).toEqual(original);
  });

  it.each([
    ["openai", "gpt-5", true],
    ["openai", " GPT-5.4 ", true],
    ["openrouter", "openai/gpt-5.4", true],
    ["custom", "vendor:GPT-5-mini", true],
    ["custom", "outer/vendor/gpt-5.8-preview", true],
    ["custom", "ft:gpt-5.4:fixture", true],
    ["custom", "notgpt-5.4", false],
    ["custom", "gpt-50", false],
    ["custom", "gpt-5x", false],
    ["custom", "gpt-4.1", false],
    ["openai", "", false],
  ])("preserves automatic prompt matching for %s/%s", (providerId, canonicalModelId, matches) => {
    for (const runtime of ["embedded", "codex", "native-fixture"]) {
      const profile = resolveBuiltInModelProfile({
        ...context,
        providerId,
        canonicalModelId,
        runtime,
      });
      expect(profile.resolved.profileId).toBe(matches ? "openclaw/gpt-5" : "openclaw/base");
      expect(prepareModelProfilePrompt(profile.resolved).contribution?.stablePrefix).toBe(
        matches ? GPT5_BEHAVIOR_CONTRACT : undefined,
      );
    }
  });

  it("inherits Tool Search defaults and renders the selected prompt through the existing renderer", () => {
    const profile = resolveBuiltInModelProfile(context);
    const prompt = prepareModelProfilePrompt(profile.resolved);
    expect(profile.toolSearch.defaults).toEqual({
      enabled: true,
      mode: "tools",
      searchDefaultLimit: 8,
      maxSearchLimit: 20,
    });
    expect(prompt.origins).toEqual({
      instructions: "openclaw/gpt-5",
      sectionReplacements: { interaction_style: "openclaw/gpt-5" },
    });
    const rendered = buildAgentHarnessBasePrompt({
      toolNames: [],
      promptContribution: prompt.contribution,
    });
    expect(rendered).toContain(GPT5_BEHAVIOR_CONTRACT);
    expect(rendered).toContain(GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY);
  });

  it("applies personality off only to the shared default style and the existing provider scope", () => {
    const shared = prepareModelProfilePrompt(resolveBuiltInModelProfile(context).resolved);
    expect(resolveModelProfilePrompt(shared, offConfig, "openai")).toEqual({
      stablePrefix: GPT5_BEHAVIOR_CONTRACT,
      sectionOverrides: {},
    });
    expect(resolveModelProfilePrompt(shared, offConfig, "openrouter")?.sectionOverrides).toEqual({
      interaction_style: GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY,
    });
    const authored = prepareModelProfilePrompt(
      resolveAuthoredPrompt({
        sectionReplacements: { interaction_style: { text: "Authored style." } },
      }).resolved,
    );
    expect(resolveModelProfilePrompt(authored, offConfig, "openai")?.sectionOverrides).toEqual({
      interaction_style: "Authored style.",
    });
    expect(authored.origins.instructions).toBe("openclaw/gpt-5");
    expect(authored.origins.sectionReplacements?.interaction_style).toBe("test/authored");
  });

  it("keeps explicit null provenance even when no common prompt remains to render", () => {
    const prompt = prepareModelProfilePrompt(
      resolveAuthoredPrompt({
        instructions: null,
        sectionReplacements: { interaction_style: null },
      }).resolved,
    );
    expect(prompt.contribution).toBeUndefined();
    expect(prompt.origins).toEqual({
      instructions: "test/authored",
      sectionReplacements: { interaction_style: "test/authored" },
    });
  });

  it("rejects unresolved prompt files instead of silently dropping their instructions", () => {
    expect(() =>
      prepareModelProfilePrompt(
        resolveAuthoredPrompt({ instructions: { file: { path: "prompts/fixture.md" } } }).resolved,
      ),
    ).toThrow("Model profile prompt files require a pack-local file loader.");
  });
});
