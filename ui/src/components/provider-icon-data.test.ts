import { describe, expect, it } from "vitest";
import { compareCloudProfiles } from "./cloud-profile-icon-data.ts";
import {
  hasProviderBrandIcon,
  modelMakerIconHint,
  providerDisplayLabel,
  resolveProviderIconName,
} from "./provider-icon-data.ts";

describe("model provider labels", () => {
  it.each([
    ["constructor", "constructor"],
    ["__proto__", "__proto__"],
    ["openai", "OpenAI"],
    ["xai", "xAI"],
    ["llama-app", "Llama"],
    ["acp-opencode", "OpenCode (ACP)"],
    ["acp-qwen", "Qwen Code (ACP)"],
    ["acp-pi", "Pi (ACP)"],
    ["acp-copilot", "GitHub Copilot CLI"],
    ["tencent-tokenhub", "Tencent TokenHub"],
    ["vllm", "vLLM"],
    ["llmman", "llmman server"],
  ])("renders provider %s as display text", (provider, label) => {
    expect(providerDisplayLabel(provider)).toBe(label);
  });

  it("keeps Llama.app distinct from llama.cpp artwork", () => {
    expect(resolveProviderIconName("llama-app")).toBe("llama");
    expect(resolveProviderIconName("llama-cpp")).toBe("llamacpp");
  });

  it("gives ACP harness groups their agent's brand mark, and llmman its own", () => {
    expect(hasProviderBrandIcon("llmman")).toBe(true);
    expect(hasProviderBrandIcon("acp-opencode")).toBe(true);
    expect(hasProviderBrandIcon("acp-copilot")).toBe(true);
    expect(resolveProviderIconName("vibe")).toBe("mistral");
    expect(resolveProviderIconName("acp-vibe")).toBe("mistral");
    expect(hasProviderBrandIcon("acp-example")).toBe(false);
  });
});

describe("cloud provider presentation", () => {
  it.each(["google", "machine0"])(
    "orders backend %s before local profiles, alphabetically within each group",
    (backend) => {
      const cloud = { id: "z-local", providerId: "crabbox", providerDisplayId: backend };
      const infrastructure = { id: "a-aws", providerId: "aws", providerDisplayId: "constructor" };
      expect(compareCloudProfiles(cloud, infrastructure)).toBeLessThan(0);
      expect(compareCloudProfiles(infrastructure, cloud)).toBeGreaterThan(0);
      expect(
        compareCloudProfiles(
          { id: "z-local", providerId: backend },
          { id: "a-aws", providerId: "crabbox" },
        ),
      ).toBeLessThan(0);
      const profiles = [
        { id: "b", providerId: "incus" },
        { id: "z", providerId: "machine0" },
        { id: "a", providerId: "custom" },
        { id: "y", providerId: "aws" },
      ];
      expect(profiles.toSorted(compareCloudProfiles).map((p) => p.id)).toEqual([
        "y",
        "z",
        "a",
        "b",
      ]);
      expect(profiles.map((p) => p.id)).toEqual(["b", "z", "a", "y"]);
    },
  );
});

it("uses configured names without reinterpreting provider identity", () => {
  expect(providerDisplayLabel("rtx-pro-workstation", { providerName: "Workstation" })).toBe(
    "Workstation",
  );
  expect(providerDisplayLabel("rtx-pro-workstation")).toBe("rtx-pro-workstation");
  expect(providerDisplayLabel("openai", { providerName: "My inference server" })).toBe(
    "My inference server",
  );
});

describe("model maker icon hints", () => {
  it.each([
    ["claude-opus-5-5", "anthropic"],
    ["gpt-6.3-astra", "openai"],
    ["o4-mini", "openai"],
    ["gemini-3-pro", "google"],
    ["grok-5", "xai"],
    ["muse-2", "meta"],
    ["kimi-k3", undefined],
    ["glm-5-4", undefined],
    ["my-claude-finetune", undefined],
    ["house-model", undefined],
  ])("guesses the maker of a cliproxy-style %s only from known prefixes", (id, maker) => {
    expect(modelMakerIconHint({ id })).toBe(maker);
  });

  it("keeps a catalog family over the id guess", () => {
    expect(modelMakerIconHint({ id: "claude-compatible", family: "qwen" })).toBe("qwen");
    expect(modelMakerIconHint(undefined)).toBeUndefined();
  });
});
