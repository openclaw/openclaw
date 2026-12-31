import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activateWorkshopPluginForTest } from "../skills/test-support/workshop-plugin.test-support.js";
import { buildAgentHarnessBasePrompt } from "./system-prompt-harness-base.js";
import { SYSTEM_PROMPT_SECTIONS } from "./system-prompt-manifest.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";

const toolNames = ["exec", "openclaw", "sessions_spawn", "image_generate", "skill_workshop"];

let resetPlugins: (() => void) | undefined;
beforeAll(async () => {
  resetPlugins = (await activateWorkshopPluginForTest()).reset;
});
afterAll(() => resetPlugins?.());

function sectionBody(prompt: string, heading: string) {
  const start = prompt.indexOf(heading);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const end = prompt.indexOf("\n## ", start + heading.length);
  return prompt.slice(start, end < 0 ? undefined : end).trim();
}

describe("buildAgentHarnessBasePrompt", () => {
  it("renders the regular prompt's policy sections byte for byte, without turn facts", () => {
    const regular = buildAgentSystemPrompt({
      workspaceDir: "/work",
      toolNames,
      runtimeInfo: { channel: "webchat" },
    });
    const base = buildAgentHarnessBasePrompt({ toolNames });

    for (const heading of [
      "## Execution Bias",
      "## Promised Work",
      "## Tool Call Style",
      "## Care",
      "## OpenClaw Control",
      "## Skill Workshop",
    ]) {
      expect(sectionBody(base, heading)).toBe(sectionBody(regular, heading));
    }
    for (const turnFact of ["## Workspace", "## Runtime\n", "## Skills", "Runtime: agent="]) {
      expect(base).not.toContain(turnFact);
    }
  });

  it("classifies every regular prompt section as shared with harnesses or covered elsewhere", () => {
    const owners = {
      shared:
        "identity communication_guidance interaction_style execution_bias promised_work provider_stable_prefix runtime_context tool_workflow tool_call_style care openclaw_control tool_guidance documentation",
      harness:
        "workspace workspace_guidance bootstrap project_context tooling skills memory delegation ui_presentation output_directives",
      turn: "session_project model_aliases sandbox project_memory elevated_level exec_approval authorized_senders messaging silent_replies collapsible_details control_ui reactions voice conversation_context provider_dynamic_suffix watched_sessions automations runtime",
      embeddedRunnerOnly: "reasoning_format",
    };
    expect(Object.values(owners).join(" ").split(" ").toSorted()).toEqual(
      SYSTEM_PROMPT_SECTIONS.map((section) => section.id).toSorted(),
    );
  });

  it.each([
    [
      "standard",
      ({
        toolNames: harnessToolNames,
        promptMode,
        promptContribution,
      }: Parameters<typeof buildAgentHarnessBasePrompt>[0]) =>
        buildAgentSystemPrompt({
          workspaceDir: "/work",
          toolNames: [...harnessToolNames],
          promptMode,
          promptContribution,
        }),
    ],
    ["harness", buildAgentHarnessBasePrompt],
  ] as const)("renders shared communication guidance once in the %s full prompt", (_, build) => {
    const guidance =
      "Match the user’s technical level. Prefer plain language and direct links or on-screen actions. Share terminal commands when requested or necessary.";
    const providerStyle = "## Interaction Style\nProvider voice.";
    const withOverride = {
      toolNames,
      promptContribution: { sectionOverrides: { interaction_style: providerStyle } },
    };

    expect(build({ toolNames }).split(guidance).length - 1).toBe(1);
    const full = build(withOverride);
    expect(full.split(guidance).length - 1).toBe(1);
    expect(full).toContain(providerStyle);
    const minimal = build({ ...withOverride, promptMode: "minimal" });
    expect(minimal).not.toContain(guidance);
    expect(minimal).toContain(providerStyle);
    expect(build({ ...withOverride, promptMode: "none" })).not.toContain(guidance);
  });

  it("keeps approval guidance when a provider replaces tool narration", () => {
    const toolCallStyle = "## Tool Call Style\nFollow the provider's short narration rule.";
    const prompt = buildAgentHarnessBasePrompt({
      toolNames,
      promptContribution: { sectionOverrides: { tool_call_style: toolCallStyle } },
    });
    const tooling = sectionBody(prompt, "## Tool Call Style");
    expect(tooling).toContain(toolCallStyle);
    expect(tooling).toContain("Only the user sends `/approve`");
    expect(tooling).not.toContain("Before each tool batch");
  });

  it("renders provider policy and gates capability guidance on the tool set", () => {
    const withTools = buildAgentHarnessBasePrompt({
      toolNames,
      promptContribution: {
        dynamicSuffix: "turn-only suffix",
        sectionOverrides: { interaction_style: "## Interaction Style\nProvider voice." },
      },
    });
    expect(withTools).toContain("Provider voice.");
    expect(withTools).toContain("`image_generate`");
    expect(withTools).not.toContain("turn-only suffix");

    expect(buildAgentHarnessBasePrompt({ toolNames: [] })).not.toContain("image_generate");
    const minimal = buildAgentHarnessBasePrompt({ toolNames, promptMode: "minimal" });
    expect(minimal).not.toContain("## Execution Bias");
    expect(minimal).not.toContain("## Documentation");
    expect(sectionBody(minimal, "## Promised Work")).toBe(
      sectionBody(withTools, "## Promised Work"),
    );

    expect(buildAgentHarnessBasePrompt({ toolNames, promptMode: "none" })).toBe(
      "You are a personal assistant running inside OpenClaw.",
    );
  });
});
