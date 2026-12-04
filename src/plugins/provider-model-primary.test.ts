import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { applyPrimaryModel, hasUsablePrimaryModelAccount } from "./provider-model-primary.js";

type Defaults = NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>;
type PrimaryCase = {
  name: string;
  defaults: Defaults;
  model: string;
  options?: Parameters<typeof applyPrimaryModel>[2];
  expectedModel: Defaults["model"];
  expectedModels: Defaults["models"];
};

const cases: PrimaryCase[] = [
  {
    name: "normalizes retired Gemini allowlist keys and fallbacks before writing the primary",
    defaults: {
      model: { primary: "openai/gpt-5.5", fallbacks: ["google/gemini-3-pro-preview"] },
      models: {
        "google/gemini-3-pro-preview": { alias: "gemini", params: { thinking: "high" } },
      },
    },
    model: "google/gemini-3-pro-preview",
    expectedModel: {
      primary: "google/gemini-3.1-pro-preview",
      fallbacks: ["google/gemini-3.1-pro-preview"],
    },
    expectedModels: {
      "google/gemini-3.1-pro-preview": { alias: "gemini", params: { thinking: "high" } },
    },
  },
  {
    name: "normalizes a preserved retired Google Gemini primary",
    defaults: { model: { primary: "google/gemini-3-pro-preview" } },
    model: "openrouter/auto",
    options: { preserveExistingPrimary: true },
    expectedModel: { primary: "google/gemini-3.1-pro-preview" },
    expectedModels: { "openrouter/auto": {} },
  },
  {
    name: "preserves an existing primary and keeps fallbacks",
    defaults: {
      model: { primary: "anthropic/claude-opus-4-6", fallbacks: ["openai/gpt-5.4"] },
    },
    model: "openrouter/auto",
    options: { preserveExistingPrimary: true },
    expectedModel: {
      primary: "anthropic/claude-opus-4-6",
      fallbacks: ["openai/gpt-5.4"],
    },
    expectedModels: { "openrouter/auto": {} },
  },
  {
    name: "normalizes retired Google Gemini default models before writing config",
    defaults: { models: { "anthropic/claude-sonnet-4-6": {} } },
    model: "google/gemini-3-pro-preview",
    expectedModel: { primary: "google/gemini-3.1-pro-preview" },
    expectedModels: {
      "anthropic/claude-sonnet-4-6": {},
      "google/gemini-3.1-pro-preview": {},
    },
  },
];

describe("applyPrimaryModel", () => {
  it.each(cases)("$name", ({ defaults, model, options, expectedModel, expectedModels }) => {
    const next = applyPrimaryModel({ agents: { defaults } }, model, options);
    expect(next.agents?.defaults?.model).toEqual(expectedModel);
    expect(next.agents?.defaults?.models).toEqual(expectedModels);
  });
});

const storedApiKey = {
  type: "api_key",
  provider: "example",
  key: "example-key",
} satisfies AuthProfileStore["profiles"][string];

type UsableAccountCase = {
  name: string;
  store: AuthProfileStore;
  cfg?: OpenClawConfig;
  primary?: string;
  pendingProfiles?: Parameters<typeof hasUsablePrimaryModelAccount>[0]["pendingProfiles"];
  expected: boolean;
};

const usableAccountCases: UsableAccountCase[] = [
  {
    name: "reports a primary whose provider has no stored account as unusable",
    store: { version: 1, profiles: {} },
    expected: false,
  },
  {
    name: "reports a primary with an eligible stored credential as usable",
    store: { version: 1, profiles: { "example:default": storedApiKey } },
    expected: true,
  },
  {
    name: "reports a primary whose only credential expired as unusable",
    store: {
      version: 1,
      profiles: {
        "example:default": {
          type: "token",
          provider: "example",
          token: "example-token",
          expires: Date.now() - 1_000,
        },
      },
    },
    expected: false,
  },
  {
    name: "reports a primary whose only credential is blocked as unusable",
    store: {
      version: 1,
      profiles: { "example:default": storedApiKey },
      usageStats: { "example:default": { blockedUntil: Date.now() + 60_000 } },
    },
    expected: false,
  },
  {
    name: "reports a primary pinned to an unusable profile as unusable",
    primary: "example/model-a@example:default",
    store: {
      version: 1,
      profiles: {
        "example:default": {
          type: "token",
          provider: "example",
          token: "example-token",
          expires: Date.now() - 1_000,
        },
        "example:backup": { type: "api_key", provider: "example", key: "backup-key" },
      },
    },
    expected: false,
  },
  {
    name: "counts credentials this sign-in produced before they persist",
    store: { version: 1, profiles: {} },
    pendingProfiles: [{ profileId: "example:default", credential: storedApiKey }],
    expected: true,
  },
  {
    name: "keeps a primary authenticated by provider config",
    store: { version: 1, profiles: {} },
    cfg: {
      models: {
        providers: {
          example: { baseUrl: "https://api.example.com", apiKey: "example-key", models: [] },
        },
      },
    },
    expected: true,
  },
];

describe("hasUsablePrimaryModelAccount", () => {
  it.each(usableAccountCases)(
    "$name",
    async ({ store, cfg, primary, pendingProfiles, expected }) => {
      await withOpenClawTestState({ label: "primary-model-account" }, async (state) => {
        state.applyEnv();
        await state.writeAuthProfiles(store);
        await expect(
          hasUsablePrimaryModelAccount({
            cfg: cfg ?? {},
            primary: primary ?? "example/model-a",
            agentDir: state.agentDir(),
            env: {},
            ...(pendingProfiles ? { pendingProfiles } : {}),
          }),
        ).resolves.toBe(expected);
      });
    },
  );
});
