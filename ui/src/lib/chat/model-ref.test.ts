// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  createAmbiguousModelCatalog,
  OPENAI_GPT5_MINI_MODEL,
} from "../../test-helpers/chat-model.ts";
import {
  buildCatalogDisplayLookup,
  buildChatModelOptionFromLookup,
  buildQualifiedChatModelValue,
  formatCatalogChatModelDisplayFromLookup,
  isChatModelIdentityMatch as matches,
  normalizeChatModelOverrideValue,
  resolveChatModelIdentity as identity,
  resolvePreferredServerChatModelValue as resolve,
  stripChatModelReleaseDateSuffix as undated,
} from "./model-ref.ts";

const ambiguous = createAmbiguousModelCatalog("gpt-5-mini", "openai", "openrouter");

describe("chat-model-ref helpers", () => {
  it.each([
    ["claude-cli", "Opus 5.5", "opus", "Opus 5.5"],
    ["claude-cli", "Sonnet 5.5", "sonnet", "Sonnet 5.5"],
    ["anthropic", "Claude Opus 5.5", " OPUS ", "Claude Opus 5.5"],
    ["openai", "GPT-5.5", "gpt", "GPT-5.5"],
    ["example", "Opus 5.5", "op", "Opus 5.5 · op"],
    ["example", "Octopus 5.5", "opus", "Octopus 5.5 · opus"],
    ["example", "Opus 5.5", "opus-prod", "Opus 5.5 · opus-prod"],
    ["example", "Opus 5.5", "writing", "Opus 5.5 · writing"],
    ["example", "Opus 5.5", "5.5", "Opus 5.5 · 5.5"],
    ["example", "Opus 5.5 writing", "writing", "Opus 5.5 writing · writing"],
    ["example", "Opus 5.5", "Opus 5.5 (custom)", "Opus 5.5 (custom)"],
    ["clawrouter", "Opus 5.5 via ClawRouter", "opus", "Opus 5.5"],
    ["clawrouter", "Example Model via ClawRouter", "Example Model", "Example Model"],
    ["clawrouter", "Example Model", "Example Model via ClawRouter", "Example Model"],
    ["clawrouter", "Example Model", "Example Model", "Example Model"],
    [
      "example",
      "Example Model via ClawRouter",
      "Example Model via ClawRouter",
      "Example Model via ClawRouter",
    ],
  ])("formats %s catalog name %s with alias %s", (provider, name, alias, label) => {
    const entry = { id: "vendor/example", provider, name, alias };
    const lookup = buildCatalogDisplayLookup([entry]);
    expect(buildChatModelOptionFromLookup(entry, lookup)).toEqual({
      value: `${provider}/vendor/example`,
      label,
    });
  });

  it("keeps case-distinct catalog display identities with shared names", () => {
    const labels = ["Shared name · model-a · custom", "Shared name · Model-A · custom"];
    const entries = ["model-a", "Model-A"].map((id) => ({
      id,
      name: "Shared name",
      provider: "custom",
    }));
    const lookup = buildCatalogDisplayLookup(entries);

    expect(entries.map((entry) => buildChatModelOptionFromLookup(entry, lookup))).toEqual([
      { value: "custom/model-a", label: labels[0] },
      { value: "custom/Model-A", label: labels[1] },
    ]);
    expect(formatCatalogChatModelDisplayFromLookup("CUSTOM/Model-A", lookup)).toBe(labels[1]);
    expect(formatCatalogChatModelDisplayFromLookup("custom/MODEL-A", lookup)).toBe(
      "MODEL-A · custom",
    );
  });

  it("keeps ambiguous raw overrides unchanged", () => {
    expect(normalizeChatModelOverrideValue("gpt-5-mini", ambiguous)).toBe("gpt-5-mini");
  });

  it.each(["openrouter/auto", "openrouter/free"])("keeps the native OpenRouter ref %s", (id) => {
    expect(buildQualifiedChatModelValue(id, "openrouter")).toBe(id);
  });

  it("keeps a literal namespaced model distinct from an unprefixed sibling", () => {
    const catalog = [
      { provider: "acme", id: "foo-1", name: "Short" },
      { provider: "acme", id: "acme/foo-1", name: "Namespaced" },
    ];
    const lookup = buildCatalogDisplayLookup(catalog);
    expect(catalog.map((entry) => buildChatModelOptionFromLookup(entry, lookup))).toEqual([
      { value: "acme/foo-1", label: "Short" },
      { value: "acme/acme/foo-1", label: "Namespaced" },
    ]);
    expect(resolve("foo-1", "acme", catalog)).toBe("acme/foo-1");
    expect(resolve("acme/foo-1", "acme", catalog)).toBe("acme/acme/foo-1");
    expect(resolve("acme/acme/foo-1", "acme", catalog)).toBe("acme/acme/foo-1");
  });

  it.each([
    ["gpt-5-mini", "openai", [], "openai/gpt-5-mini"],
    ["gpt-5-mini", "openai", ambiguous, "openai/gpt-5-mini"],
    [
      "google/gemma-4-26b-a4b-it",
      "openrouter",
      createAmbiguousModelCatalog("google/gemma-4-26b-a4b-it", "google", "openrouter"),
      "openrouter/google/gemma-4-26b-a4b-it",
    ],
    [
      "moonshotai/kimi-k2.5",
      "zai",
      createAmbiguousModelCatalog("moonshotai/kimi-k2.5", "nvidia"),
      "nvidia/moonshotai/kimi-k2.5",
    ],
    ["openai/gpt-5-mini", "openai", [OPENAI_GPT5_MINI_MODEL], "openai/gpt-5-mini"],
    ["openai/gpt-5-mini", "zai", [], "openai/gpt-5-mini"],
    ["gpt-5-mini", null, [OPENAI_GPT5_MINI_MODEL], "openai/gpt-5-mini"],
  ])(
    "resolves server model %s with provider %s and catalog %j",
    (model, provider, catalog, expected) => {
      expect(resolve(model, provider, catalog)).toBe(expected);
    },
  );

  it.each([
    ["gpt-5-mini", "openai", [], "openai/gpt-5-mini"],
    ["gpt-5-mini", "openai", [OPENAI_GPT5_MINI_MODEL], "openai/gpt-5-mini"],
    ["gpt-5-mini", "openrouter", [OPENAI_GPT5_MINI_MODEL], "openrouter/gpt-5-mini"],
    ["gpt-5-mini", "codex", [], "openai/gpt-5-mini"],
    ["openai/gpt-5-mini", "openai", [OPENAI_GPT5_MINI_MODEL], "openai/openai/gpt-5-mini"],
    ["openai/gpt-5-mini", "zai", [], "zai/openai/gpt-5-mini"],
    ["google/gemma-4-26b-a4b-it", "openrouter", [], "openrouter/google/gemma-4-26b-a4b-it"],
    ["moonshotai/kimi-k2.6", "moonshotai", [], "moonshotai/moonshotai/kimi-k2.6"],
    ["moonshotai/kimi-k2.6", "openrouter", [], "openrouter/moonshotai/kimi-k2.6"],
    ["claude-sonnet-4-6", "claude-cli", [], "anthropic/claude-sonnet-4-6"],
    ["gemini-3-pro-preview", "google-gemini-cli", [], "google/gemini-3-pro-preview"],
    ["", "openai", [], ""],
    ["gpt-5-mini", null, [], "gpt-5-mini"],
  ])("identifies server model %s with provider %s as %s", (model, provider, catalog, expected) => {
    expect(identity(model, provider, catalog)).toBe(expected);
  });

  it("keeps a namespaced catalog id distinct from its provider prefix", () => {
    const catalog = [
      { provider: "acme", id: "foo-1", name: "Short" },
      { provider: "acme", id: "acme/foo-1", name: "Namespaced" },
    ];
    expect(identity("acme/foo-1", "acme", catalog)).toBe("acme/acme/foo-1");
    expect(identity("acme/foo-1", "acme", [catalog[0]!])).toBe("acme/acme/foo-1");
    expect(identity("acme/acme/foo-1", "acme", catalog)).toBe("acme/acme/acme/foo-1");
  });

  it("keeps an openrouter id that itself contains a slash", () => {
    const catalog = [{ provider: "openrouter", id: "google/gemma-4-26b-a4b-it", name: "Gemma" }];
    expect(identity("google/gemma-4-26b-a4b-it", "openrouter", catalog)).toBe(
      "openrouter/google/gemma-4-26b-a4b-it",
    );
  });

  it.each([
    ["anthropic/claude-sonnet-4-5-20250929", "anthropic/claude-sonnet-4-5"],
    ["openai/gpt-5.1-2025-11-13", "openai/gpt-5.1"],
    ["openai/gpt-5.1-20251113", "openai/gpt-5.1"],
    ["openrouter/anthropic/claude-sonnet-4-5-20250929", "openrouter/anthropic/claude-sonnet-4-5"],
  ])("removes the release date from %s", (value, expected) => {
    expect(undated(value)).toBe(expected);
  });

  it.each(["anthropic/claude-sonnet-4-5", "claude-sonnet-4-5-20250929", "example/model-v1"])(
    "keeps %s unchanged without a release date on a qualified id",
    (value) => {
      expect(undated(value)).toBe(value);
    },
  );

  it.each([
    ["anthropic/claude-sonnet-4-5-20250929", "anthropic/claude-sonnet-4-5", true],
    ["openai/gpt-5.1-2025-11-13", "openai/gpt-5.1", true],
    ["example/primary", "example/primary", true],
    ["openai/gpt-5.1-2025-11-13", "openai/gpt-5.2", false],
    ["openai/gpt-5.1-2025-11-13", "anthropic/gpt-5.1", false],
    ["openai/gpt-5.1", "openai/gpt-5.1-2025-11-13", false],
    ["", "openai/gpt-5.1", false],
  ])("matches running model %s with saved model %s as %s", (active, saved, expected) => {
    expect(matches(active, saved)).toBe(expected);
  });

  it("keeps separately selectable dated catalog models distinct", () => {
    const dated = { provider: "example", id: "primary-20251201", name: "Primary dated" };
    const undated = { provider: "example", id: "primary", name: "Primary" };
    expect(matches("example/primary-20251201", "example/primary", [undated])).toBe(true);
    expect(matches("example/primary-20251201", "example/primary", [undated, dated])).toBe(false);
  });

  it("matches Claude CLI and canonical Anthropic provider identities", () => {
    expect(
      matches(
        identity("claude-sonnet-4-6", "claude-cli"),
        identity("claude-sonnet-4-6", "anthropic"),
      ),
    ).toBe(true);
  });
});
