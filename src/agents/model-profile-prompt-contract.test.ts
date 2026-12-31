import { type AgentProfileV2Chat, parseAgentProfileV2Yaml } from "agentprofiles";
import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "../../packages/ai/src/utils/system-prompt-cache-boundary.js";
import { resolveProviderSystemPromptContribution } from "../plugins/provider-runtime.js";
import { isRecordedModelFallbackStop } from "./model-fallback-stop.js";
import { prepareModelProfilePrompt } from "./model-profile-prompt.js";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import { BASE_MODEL_PROFILE_YAML } from "./model-profiles/base.generated.js";
import { GPT5_MODEL_PROFILE } from "./model-profiles/gpt-5.generated.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";

const route = { provider: "openai", modelId: "gpt-5.4" };
const workspaceDir = "/workspace/prompt-fixture";
const inheritedSuffix = "  Session guidance.\nKeep this line.\n";

type Prompt = NonNullable<AgentProfileV2Chat["prompt"]>;

function profile(name: string, parent: string, prompt: Prompt) {
  return {
    apiVersion: "agentprofiles.io/v2",
    kind: "AgentProfile",
    metadata: { namespace: "fixture", name },
    extends: parent,
    spec: { common: { behavior: { chat: { prompt } } } },
  };
}

function select(prompt: Prompt) {
  const resolve = prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [
        parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML),
        GPT5_MODEL_PROFILE,
        profile("session", "openclaw/gpt-5", { runtimeInstructions: { text: inheritedSuffix } }),
        profile("turn", "fixture/session", prompt),
      ],
      bindings: [],
    },
    { fallbackProfileId: "openclaw/base" },
  );
  return resolve(
    {
      runtime: "embedded",
      task: "chat",
      providerId: route.provider,
      canonicalModelId: route.modelId,
    },
    { agent: "fixture/turn" },
  );
}

function prepare(prompt: Prompt) {
  return prepareModelProfilePrompt(select(prompt).resolved);
}

describe("embedded profile prompt contract", () => {
  it.each(["tool_call_style", "exec_approval", "future_section"])(
    "rejects a profile replacement for %s",
    async (section) => {
      const sectionReplacements = { [section]: { text: "Replacement." } };
      const result = Promise.resolve().then(() => prepare({ sectionReplacements }));
      await expect(result).rejects.toThrow(`${section}. Remove this replacement`);
      await expect(result).rejects.toSatisfy(isRecordedModelFallbackStop);
    },
  );

  it("bounds a complete suffix by encoded bytes without truncating it", () => {
    const text = "é".repeat(4096);
    expect(prepare({ runtimeInstructions: { text } }).contribution?.dynamicSuffix).toBe(text);
    expect(() => prepare({ runtimeInstructions: { text: text + "a" } })).toThrow(
      /byte budget.*8192 UTF-8 bytes/,
    );
  });

  it.each([
    ["instructions", 8192],
    ["interaction_style", 4096],
    ["execution_bias", 704],
  ] as const)("bounds authored %s by encoded bytes", (field, bytes) => {
    const prompt = (text: string): Prompt =>
      field === "instructions"
        ? { instructions: { text } }
        : { sectionReplacements: { [field]: { text } } };
    const text = "é".repeat(bytes / 2);
    const contribution = prepare(prompt(text)).contribution;
    expect(
      field === "instructions"
        ? contribution?.stablePrefix
        : contribution?.sectionOverrides?.[field],
    ).toBe(text);
    expect(() => prepare(prompt(text + "a"))).toThrow(
      new RegExp(`byte budget.*${bytes} UTF-8 bytes`),
    );
  });

  it("rejects runtime instruction files without a pack loader", () => {
    const runtimeInstructions = { file: { path: "prompts/turn.md" } };
    expect(() => prepare({ runtimeInstructions })).toThrow(/files.*Use inline text/);
  });

  it("retains a suffix alone and permits null suppression without hiding approvals", () => {
    const suppressed = {
      instructions: null,
      sectionReplacements: { interaction_style: null, tool_call_style: null },
    };
    const { contribution, origins } = prepare(suppressed);
    expect(origins).toMatchObject({
      instructions: "fixture/turn",
      sectionReplacements: { interaction_style: "fixture/turn", tool_call_style: "fixture/turn" },
      runtimeInstructions: "fixture/session",
    });
    expect(contribution?.stablePrefix).toBeUndefined();
    expect(contribution?.sectionOverrides?.interaction_style).toBeUndefined();
    expect(contribution?.dynamicSuffix).toBe(inheritedSuffix);
    const params = { workspaceDir, toolNames: ["exec"], promptContribution: contribution };
    const minimal = buildAgentSystemPrompt({ ...params, promptMode: "minimal" });
    expect(minimal).toContain("## Exec Approvals");
    expect(minimal.split(SYSTEM_PROMPT_CACHE_BOUNDARY)[1]).toContain(inheritedSuffix.trim());
    const none = buildAgentSystemPrompt({ ...params, promptMode: "none" });
    expect(none).not.toContain("Session guidance.");

    const empty = prepare({ ...suppressed, runtimeInstructions: null });
    expect(empty.contribution).toBeUndefined();
    expect(empty.origins.runtimeInstructions).toBe("fixture/turn");
  });

  it("keeps both turn suffixes after the cache boundary with friendly style off", () => {
    function render(trigger: "user" | "heartbeat", text: string) {
      const promptContribution = resolveProviderSystemPromptContribution({
        provider: route.provider,
        context: {
          ...route,
          trigger,
          promptMode: "full",
          config: { plugins: { entries: { openai: { config: { personality: "off" } } } } },
        },
        modelProfile: select({
          runtimeInstructions: { text },
          sectionReplacements: { execution_bias: { text: "Shared execution preference." } },
        }),
        runtimeHandle: {
          ...route,
          plugin: {
            id: route.provider,
            label: "Fixture",
            auth: [],
            resolvePromptOverlay: ({ baseOverlay }) => {
              expect(baseOverlay?.dynamicSuffix).toBe(text);
              return {
                dynamicSuffix: `Provider trigger ${trigger}`,
                sectionOverrides: { tool_call_style: "Provider tool guidance." },
              };
            },
            resolveSystemPromptContribution: (context) => {
              expect(context.profilePromptOrigins?.runtimeInstructions).toBe("fixture/turn");
              return { dynamicSuffix: `Provider trigger ${context.trigger}` };
            },
          },
        },
      });
      expect(promptContribution?.dynamicSuffix).toBe(`${text}\n\nProvider trigger ${trigger}`);
      expect(promptContribution?.sectionOverrides?.interaction_style).toBeUndefined();
      const [stable, dynamic] = buildAgentSystemPrompt({
        workspaceDir,
        toolNames: ["exec"],
        promptContribution,
      }).split(SYSTEM_PROMPT_CACHE_BOUNDARY);
      expect(stable).toContain("<persona_latch>");
      expect(stable).toContain("Shared execution preference.");
      expect(stable).not.toContain(text);
      expect(dynamic).toContain("Provider tool guidance.");
      expect(dynamic).toContain(`${text}\n\nProvider trigger ${trigger}`);
      return stable;
    }
    expect(render("user", "First turn.")).toBe(render("heartbeat", "Next turn."));
  });
});
