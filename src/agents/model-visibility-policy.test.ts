// Explicit model policy tests keep catalog metadata separate from override restrictions.
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.js";
import { createWarnLogCapture } from "../logging/test-helpers/warn-log-capture.js";
import { resolveDefaultModelForAgent } from "./model-selection-config.js";
import { getModelRefStatus } from "./model-selection-resolve.js";
import { createModelVisibilityPolicy } from "./model-visibility-policy.js";

function createPolicy(cfg: OpenClawConfig, agentId?: string) {
  return createModelVisibilityPolicy({
    cfg,
    catalog: [
      { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet" },
      {
        provider: "clawrouter",
        id: "anthropic/claude-haiku-4-5",
        name: "Claude Haiku via ClawRouter",
      },
      {
        provider: "clawrouter",
        id: "google/gemini-3.5-flash",
        name: "Gemini Flash via ClawRouter",
      },
      { provider: "external", id: "sensitive", name: "Sensitive external model" },
      { provider: "openai", id: "gpt-5.5", name: "GPT 5.5" },
      { provider: "openai", id: "gpt-5.6-sol", name: "GPT 5.6 Sol" },
    ],
    defaultProvider: "openai",
    defaultModel: "gpt-5.5",
    agentId,
  });
}

describe("explicit model visibility policy", () => {
  it("tracks every selected model ref, but not metadata-only map keys, as configured", () => {
    const cfg = {
      agents: {
        defaults: {
          model: {
            primary: "demo/default-primary",
            fallbacks: ["demo/default-fallback"],
          },
          models: { "demo/default-alias": { alias: "default" } },
          utilityModel: "demo/default-utility",
          imageModel: {
            primary: "demo/image",
            fallbacks: ["demo/image-fallback"],
          },
          pdfModel: { primary: "demo/pdf", fallbacks: ["demo/pdf-fallback"] },
          modelPolicy: { allow: [] },
        },
        entries: {
          research: {
            model: { primary: "demo/primary", fallbacks: ["demo/fallback"] },
            models: { "demo/agent-alias": { alias: "agent" } },
            utilityModel: "demo/agent-utility",
          },
        },
      },
    } as OpenClawConfig;
    const policy = createModelVisibilityPolicy({
      cfg,
      catalog: [],
      defaultProvider: "openai",
      agentId: "research",
    });

    const configuredRefs = [
      "demo/default-primary",
      "demo/default-fallback",
      "demo/agent-utility",
      "demo/image",
      "demo/image-fallback",
      "demo/pdf",
      "demo/pdf-fallback",
      "demo/primary",
      "demo/fallback",
    ];
    const configuredKeys = configuredRefs.map((ref) => JSON.stringify(["demo", ref.slice(5)]));
    expect(configuredKeys.filter((key) => !policy.configuredKeys.has(key))).toEqual([]);
    // Aliases and per-model params are metadata; they do not pin a model in the picker.
    expect(policy.configuredKeys.has(JSON.stringify(["demo", "default-alias"]))).toBe(false);
    expect(policy.configuredKeys.has(JSON.stringify(["demo", "agent-alias"]))).toBe(false);
  });

  it("keeps overrides open when model entries only configure aliases or params", () => {
    const policy = createPolicy({
      meta: { migrations: { modelPolicyAllowlist: true } },
      agents: {
        defaults: {
          models: {
            "anthropic/claude-sonnet-4-6": { alias: "sonnet" },
          },
        },
      },
    });

    expect(policy.allowAny).toBe(true);
    expect(policy.allows({ provider: "openai", model: "gpt-5.6-sol" })).toBe(true);
  });

  it("retains automatic defaults and fallbacks without permitting manual overrides", () => {
    const policy = createPolicy({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-5.5",
            fallbacks: ["external/sensitive"],
          },
          modelPolicy: { allow: ["openai/safe"] },
        },
      },
    });

    expect(policy.allows({ provider: "openai", model: "gpt-5.5" })).toBe(false);
    expect(policy.resolveSelection({ provider: "openai", model: "gpt-5.5" })).toEqual({
      provider: "openai",
      model: "gpt-5.5",
    });
    expect(policy.allows({ provider: "openai", model: "safe" })).toBe(true);
    expect(policy.allows({ provider: "external", model: "sensitive" })).toBe(false);
    expect(
      policy.allowedCatalog.some(
        (entry) => entry.provider === "external" && entry.id === "sensitive",
      ),
    ).toBe(false);
    expect(policy.retainedKeys).toEqual(
      new Set(['["openai","gpt-5.5"]', '["external","sensitive"]']),
    );
  });

  it.each([
    { name: "default empty chain", agentId: undefined, agentModel: undefined, fallbacks: [] },
    {
      name: "agent empty chain overrides global fallbacks",
      agentId: "fastbot",
      agentModel: { primary: "external/sensitive", fallbacks: [] },
      fallbacks: ["openai/gpt-5.5"],
    },
    {
      name: "native agent primary is strict without its own fallbacks",
      agentId: "fastbot",
      agentModel: "external/sensitive",
      fallbacks: ["openai/gpt-5.5"],
    },
  ])("rejects catalog substitution for $name", ({ agentId, agentModel, fallbacks }) => {
    const policy = createPolicy(
      {
        agents: {
          defaults: {
            model: { primary: "external/sensitive", fallbacks },
            modelPolicy: { allow: ["openai/*"] },
          },
          ...(agentModel ? { entries: { fastbot: { model: agentModel } } } : {}),
        },
      },
      agentId,
    );

    expect(() => policy.resolveSelection({ provider: "external", model: "sensitive" })).toThrow(
      'Configured model "external/sensitive" is not allowed by agents.defaults.modelPolicy.allow and model fallback is disabled.',
    );
    expect(policy.resolveSelection({ provider: "openai", model: "gpt-5.5" })).toEqual({
      provider: "openai",
      model: "gpt-5.5",
    });
  });

  it("warns when a wildcard policy substitutes the configured default", async () => {
    const capture = createWarnLogCapture("model-policy-fallback");
    try {
      const policy = createPolicy({
        agents: {
          defaults: {
            model: { primary: "external/sensitive", fallbacks: ["openai/gpt-5.5"] },
            modelPolicy: { allow: ["openai/*"] },
          },
        },
      });
      const requested = { provider: "external", model: "sensitive" };
      expect(policy.resolveSelection(requested)).toEqual({ provider: "openai", model: "gpt-5.5" });
      expect(policy.allows(requested)).toBe(false);
      expect(await capture.findText("Falling back to")).toContain('"external/sensitive"');
      expect(await capture.findText("Falling back to")).toContain('"openai/gpt-5.5"');
    } finally {
      capture.cleanup();
    }
  });

  it("retains the selected default identity after manifest alias resolution", () => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          model: "custom/latest",
          modelPolicy: { allow: ["custom/other"] },
        },
      },
    };
    const manifestPlugins = [
      {
        modelIdNormalization: {
          providers: { custom: { aliases: { latest: "middle", middle: "final" } } },
        },
      },
    ];
    const selected = resolveDefaultModelForAgent({
      cfg,
      manifestPlugins,
      allowPluginNormalization: false,
    });
    if (!selected) {
      throw new Error("expected a configured default");
    }
    const policy = createModelVisibilityPolicy({
      cfg,
      catalog: [],
      defaultProvider: selected.provider,
      defaultModel: selected,
      manifestPlugins,
      allowManifestNormalization: true,
    });

    expect(selected).toEqual({ provider: "custom", model: "middle" });
    expect(policy.retainedKeys).toEqual(new Set(['["custom","middle"]']));
    expect(policy.allows(selected)).toBe(false);
  });

  it("does not widen an unresolved legacy restriction while preserving its automatic default", () => {
    const policy = createModelVisibilityPolicy({
      cfg: { agents: { defaults: { models: { "/": {} }, model: "fixture/automatic" } } },
      catalog: [{ provider: "fixture", id: "other", name: "Other" }],
      defaultProvider: "fixture",
      defaultModel: "automatic",
      allowManifestNormalization: false,
      allowPluginNormalization: false,
    });
    expect(policy.allowAny).toBe(false);
    expect(policy.allowedCatalog).toEqual([]);
    expect(policy.allows({ provider: "fixture", model: "other" })).toBe(false);
    expect(policy.allows({ provider: "fixture", model: "automatic" })).toBe(false);
    expect(policy.resolveSelection({ provider: "fixture", model: "automatic" })).toEqual({
      provider: "fixture",
      model: "automatic",
    });
  });

  it.each([
    ["custom/team", "Reader", "custom/*"],
    ["custom", "custom/team/Reader", "custom/team/*"],
  ])("keeps %s/%s outside the literal wildcard %s", (provider, model, allow) => {
    const cfg = {
      agents: {
        defaults: { model: { fallbacks: ["custom/team/Reader"] }, modelPolicy: { allow: [allow] } },
      },
    };
    const allowed = { provider: "custom", model: "team/Reader" };
    const candidate = { provider, model };
    const policy = createModelVisibilityPolicy({
      cfg,
      catalog: [
        { provider: allowed.provider, id: allowed.model, name: "Allowed model" },
        { provider, id: model, name: "Other literal default" },
      ],
      defaultProvider: provider,
      defaultModel: model,
    });

    expect(policy.allowAny).toBe(false);
    expect(policy.allows(allowed)).toBe(true);
    expect(policy.allowsByWildcard(allowed)).toBe(true);
    expect(policy.allows(candidate)).toBe(false);
    expect.soft(policy.allowsByWildcard(candidate)).toBe(false);
    expect.soft(policy.resolveSelection(candidate)).toEqual(allowed);
    expect
      .soft(
        getModelRefStatus({
          cfg,
          catalog: policy.allowedCatalog,
          ref: candidate,
          defaultProvider: provider,
          defaultModel: model,
        }).allowed,
      )
      .toBe(false);
  });

  it.each(
    [0, 1, 2, 3].flatMap((depth) =>
      [false, true].flatMap((padded) =>
        [false, true].map((reversed) => ({ depth, padded, reversed })),
      ),
    ),
  )(
    "keeps wildcard membership at depth $depth (padded=$padded, reversed=$reversed)",
    ({ depth, padded, reversed }) => {
      const segments = ["team", "department", "project"].slice(0, depth);
      const prefix = segments.length ? `${segments.join("/")}/` : "";
      const wildcardParts = ["fixture", ...segments, "*"];
      const wildcard = padded ? ` ${wildcardParts.join(" / ")} ` : wildcardParts.join("/");
      // Membership is declared by fixture role, independently of the production matcher.
      const candidates = [
        { provider: "fixture", id: `${prefix}Reader`, wildcard: true, allowed: true },
        { provider: "fixture", id: `${prefix}nested/Reader`, wildcard: true, allowed: true },
        { provider: "other", id: `${prefix}Reader`, wildcard: false, allowed: false },
        {
          provider: "fixture",
          id: segments.join("/") || "Root",
          wildcard: depth === 0,
          allowed: depth === 0,
        },
        {
          provider: "fixture",
          id: segments.length ? `${segments.join("/")}X/Reader` : "Sibling/Reader",
          wildcard: depth === 0,
          allowed: depth === 0,
        },
        { provider: "other", id: "Exact", wildcard: false, allowed: true },
        { provider: "other", id: "ExactExtra", wildcard: false, allowed: false },
      ];
      const ordered = reversed ? candidates.toReversed() : candidates;
      const catalog = ordered.map(({ provider, id }) => ({ provider, id, name: id }));
      const policy = createModelVisibilityPolicy({
        cfg: {
          agents: {
            defaults: {
              modelPolicy: { allow: [wildcard, padded ? " other / Exact " : "other/Exact"] },
            },
          },
        },
        catalog,
        defaultProvider: "fixture",
        manifestPlugins: [],
        allowManifestNormalization: false,
        allowPluginNormalization: false,
      });

      expect(policy.allowAny).toBe(false);
      for (const { provider, id, allowed, wildcard: covered } of candidates) {
        const ref = { provider, model: id };
        expect(policy.allows(ref), `${provider}/${id}`).toBe(allowed);
        expect(policy.allowsByWildcard(ref), `${provider}/${id}`).toBe(covered);
      }
      expect(policy.allows({ provider: "fixture", model: `${prefix}uncataloged/New` })).toBe(true);
      expect(policy.allowedCatalog).toEqual(
        ordered
          .filter(({ allowed }) => allowed)
          .map(({ provider, id }) => ({ provider, id, name: id })),
      );
    },
  );

  it("accepts the role model-name prefix grammar in agent policies", () => {
    const policy = createPolicy({
      agents: { defaults: { modelPolicy: { allow: ["openai/gpt-5.6-*"] } } },
    });

    expect(policy.allows({ provider: "openai", model: "gpt-5.6-sol" })).toBe(true);
    expect(policy.allowsByWildcard({ provider: "openai", model: "gpt-5.6-sol" })).toBe(true);
    expect(policy.allows({ provider: "openai", model: "gpt-5.5" })).toBe(false);
    expect(policy.allowedCatalog.map((entry) => `${entry.provider}/${entry.id}`)).toEqual([
      "openai/gpt-5.6-sol",
    ]);
  });

  it("resolves conflicting policy aliases in each agent's model map", () => {
    const cfg: OpenClawConfig = {
      agents: {
        entries: {
          research: {
            models: { "anthropic/claude-sonnet-4-6": { alias: "sonnet" } },
            modelPolicy: { allow: ["sonnet"] },
          },
          writer: {
            models: { "openai/gpt-5.6-sol": { alias: "sonnet" } },
            modelPolicy: { allow: ["sonnet"] },
          },
        },
      },
    };

    const research = createPolicy(cfg, "research");
    expect(research.allows({ provider: "anthropic", model: "claude-sonnet-4-6" })).toBe(true);
    expect(research.allows({ provider: "openai", model: "gpt-5.6-sol" })).toBe(false);

    const writer = createPolicy(cfg, "writer");
    expect(writer.allows({ provider: "openai", model: "gpt-5.6-sol" })).toBe(true);
    expect(writer.allows({ provider: "anthropic", model: "claude-sonnet-4-6" })).toBe(false);
  });

  it("resolves an inherited default policy alias in the default scope", () => {
    const policy = createPolicy(
      {
        meta: { migrations: { modelPolicyAllowlist: true } },
        agents: {
          defaults: {
            models: { "anthropic/claude-sonnet-4-6": { alias: "approved" } },
            modelPolicy: { allow: ["approved"] },
          },
          entries: { research: { models: { "openai/gpt-5.6-sol": { alias: "approved" } } } },
        },
      },
      "research",
    );

    expect(policy.allows({ provider: "anthropic", model: "claude-sonnet-4-6" })).toBe(true);
    expect(policy.allows({ provider: "openai", model: "gpt-5.6-sol" })).toBe(false);
  });

  it("does not let unmarked per-agent metadata override an explicit default policy", () => {
    const policy = createPolicy(
      {
        agents: {
          defaults: { modelPolicy: { allow: ["openai/*"] } },
          entries: { research: { models: { "external/sensitive": { alias: "sensitive" } } } },
        },
      },
      "research",
    );

    expect(policy.allowAny).toBe(false);
    expect(policy.allowConfigPath).toBe("agents.defaults.modelPolicy.allow");
    expect(policy.allows({ provider: "openai", model: "gpt-5.6-sol" })).toBe(true);
    expect(policy.allows({ provider: "external", model: "sensitive" })).toBe(false);
  });

  it("inherits the unmarked legacy default restriction despite per-agent metadata", () => {
    const policy = createPolicy(
      {
        agents: {
          defaults: { models: { "openai/*": {} } },
          entries: { research: { models: { "anthropic/claude-sonnet-4-6": { alias: "sonnet" } } } },
        },
      },
      "research",
    );

    expect(policy.allowAny).toBe(false);
    expect(policy.allowConfigPath).toBe("agents.defaults.models");
    expect(policy.allowRepairConfigPath).toBe("agents.defaults.modelPolicy.allow");
    expect(policy.allows({ provider: "anthropic", model: "claude-sonnet-4-6" })).toBe(false);
    expect(policy.allows({ provider: "openai", model: "gpt-5.6-sol" })).toBe(true);
  });
});
