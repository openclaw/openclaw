import assert from "node:assert/strict";
import { afterEach, expect, it } from "vitest";
import { resolveDefaultTokenProfileId } from "../agents/auth-profiles/identity.js";
import {
  resolveProviderConfigSecretInput,
  resolveProviderEntryApiKeyProfileReference,
  shouldPreferExplicitConfigApiKeyAuth,
} from "../agents/model-auth-provider-config.js";
import { resolveApiKeyForProviderCore } from "../agents/model-auth-provider.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getCurrentPluginMetadataSnapshot,
  withPluginMetadataSnapshotScope,
} from "../plugins/current-plugin-metadata-snapshot.js";
import {
  resolveManagedPluginInstallRequest,
  resolvePluginInstallSourcePlan,
} from "../plugins/install-source-plan.js";
import type { PluginManifestProviderAuthChoice } from "../plugins/manifest-types.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { applyAuthProfileConfig } from "../plugins/provider-auth-helpers.js";
import {
  formatProviderLoginControlUiHandoff,
  resolveProviderChannelLoginChoice,
} from "../plugins/provider-login-options.js";
import { formatModelProviderSetup } from "./model-provider-setup.js";
import { parseSystemAgentOperation } from "./operations-parse.js";

afterEach(clearRuntimeConfigSnapshot);

function guidance(
  provider?: string,
  config: OpenClawConfig = {},
  input = provider ?? "Fireworks AI",
  choices?: PluginManifestProviderAuthChoice[],
) {
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: provider
      ? [
          {
            id: provider,
            providers: choices
              ? [...new Set(choices.map((choice) => choice.provider))]
              : [provider],
            providerAuthChoices: choices ?? [
              {
                provider,
                method: "api-key",
                choiceId: `${provider}-api-key`,
                choiceLabel: `${provider} API key`,
                appGuidedSecret: true,
              },
            ],
          },
        ]
      : [],
  });
  return withPluginMetadataSnapshotScope(
    snapshot,
    () => {
      setRuntimeConfigSnapshot(config, config);
      return formatModelProviderSetup(input);
    },
    { config, trustConfigIdentity: true },
  );
}

it("routes installed providers before the CLI has an active metadata snapshot", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    expect(getCurrentPluginMetadataSnapshot()).toBeUndefined();
    expect(parseSystemAgentOperation("connect x-ai")).toEqual({
      kind: "model-setup",
      provider: "x-ai",
    });
    expect(parseSystemAgentOperation("connect vllm")).toEqual({
      kind: "model-setup",
      provider: "vllm",
    });
    expect(parseSystemAgentOperation("connect telegram")).toEqual({
      kind: "channel-setup",
      channel: "telegram",
    });
    for (const provider of ["xai", "openrouter"]) {
      const message = formatModelProviderSetup(provider);
      expect(message).toContain("OAuth");
      expect(message).toContain("The next steps apply only to");
      expect(message).toContain(`paste-api-key --provider ${provider} --agent AGENT_ID`);
      expect(message).toContain(`models.providers.${provider}.apiKey`);
    }
  });
});

it("names every eligible sign-in or regional choice without widening an explicit method", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const account = formatModelProviderSetup("openai");
    for (const label of ["Codex login", "Sign in with ChatGPT", "OpenAI API Key"]) {
      expect(account).toContain(label);
    }
    const regions = formatModelProviderSetup("xiaomi-token-plan");
    for (const region of ["China", "Europe", "Singapore"]) {
      expect(regions).toContain(region);
    }
    const china = formatModelProviderSetup("xiaomi-token-plan-cn");
    expect(china).toContain("China");
    expect(china).not.toMatch(/Europe|Singapore|paste-api-key/u);
  });
});

it("keeps a different catalog API out of the parent account's sign-in", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const config = {
      models: {
        providers: {
          openai: { baseUrl: "https://api.openai.com/v1", models: [], apiKey: "existing-key" },
        },
      },
    };
    setRuntimeConfigSnapshot(config, config);
    const alias = "azure-openai-responses";
    expect(parseSystemAgentOperation(`connect ${alias}`)).toEqual({
      kind: "model-setup",
      provider: alias,
    });
    const message = formatModelProviderSetup(alias);
    expect(message).toContain("endpoint");
    expect(message).not.toMatch(/paste-api-key|SecretRef|existing-key|ChatGPT|OpenAI API Key/u);
    const parent = formatModelProviderSetup("openai");
    expect(parent).toContain("sign-in method");
    expect(parent).not.toMatch(/existing-key|paste-api-key/u);
    for (const [id, provider] of [
      ["fireworks-ai", "fireworks"],
      ["kilo", "kilocode"],
      ["togetherai", "together"],
    ]) {
      expect(formatModelProviderSetup(id)).toContain(`paste-api-key --provider ${provider} `);
    }
  });
});

it("keeps a token connection on its setup-token method", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const config: OpenClawConfig = {
      models: {
        providers: {
          anthropic: { auth: "token", baseUrl: "https://models.example.test/v1", models: [] },
        },
      },
    };
    setRuntimeConfigSnapshot(config, config);
    const token = formatModelProviderSetup("anthropic/setup-token");
    expect(token).toContain("Anthropic setup-token");
    expect(token).toContain("Find local models");
    expect(token).not.toMatch(/paste-api-key|SecretRef|API key|Claude CLI/u);
    expect(formatModelProviderSetup("anthropic")).toBe(token);
  });
});

it("offers the saved manual token method without a provider auth setting", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const config = applyAuthProfileConfig(
      {},
      {
        profileId: resolveDefaultTokenProfileId("anthropic"),
        provider: "anthropic",
        mode: "token",
      },
    );
    setRuntimeConfigSnapshot(config, config);
    const message = formatModelProviderSetup("anthropic");
    expect(message).toContain("Anthropic setup-token");
    expect(message).toContain("Find local models");
    expect(message).toContain("separate profile");
    expect(message).toContain("models auth list --provider anthropic --agent AGENT_ID --json");
    expect(message).toContain("models auth order get --provider anthropic --agent AGENT_ID");
    expect(message).not.toMatch(/stop the Gateway|paste-token/u);
    expect(message).not.toMatch(/paste-api-key|SecretRef|API key|Claude CLI|anthropic:manual/u);
  });
});

it.each([true, false])(
  "checks a named token binding before key entry (listed: %s)",
  async (listed) => {
    await using cache = createPluginCache();
    const provider = "anthropic";
    const profileId = "anthropic:work";
    const models = {
      providers: {
        [provider]: { baseUrl: "https://models.example.test/v1", models: [], apiKey: profileId },
      },
    };
    const cfg = listed
      ? applyAuthProfileConfig({ models }, { provider, profileId, mode: "token" })
      : { models };
    const selected = await resolveApiKeyForProviderCore({
      cfg,
      provider,
      store: {
        version: 1,
        profiles: { [profileId]: { type: "token", provider, token: "synthetic-token" } },
      },
    });
    expect(selected.profileId).toBe(profileId);
    withPluginCache(cache, () => {
      setRuntimeConfigSnapshot(cfg, cfg);
      const message = formatModelProviderSetup(provider);
      expect(message).toContain("Settings → Models");
      expect(message).toContain("sign-in method");
      expect(message).not.toMatch(/paste-api-key|SecretRef|anthropic:work|synthetic-token/u);
    });
  },
);

it.each(["token", "oauth"] as const)(
  "checks a bound API key before suggesting sign-in with %s",
  async (auth) => {
    await using cache = createPluginCache();
    const provider = "anthropic";
    const profileId = "anthropic:work";
    const cfg: OpenClawConfig = {
      models: {
        providers: {
          [provider]: {
            baseUrl: "https://models.example.test/v1",
            models: [],
            auth,
            apiKey: profileId,
          },
        },
      },
    };
    const selected = await resolveApiKeyForProviderCore({
      cfg,
      provider,
      store: {
        version: 1,
        profiles: { [profileId]: { type: "api_key", provider, key: "synthetic-bound" } },
      },
    });
    expect(selected.profileId).toBe(profileId);
    withPluginCache(cache, () => {
      setRuntimeConfigSnapshot(cfg, cfg);
      const message = formatModelProviderSetup(provider);
      expect(message).toContain("models auth order get --provider anthropic --agent AGENT_ID");
      expect(message).toContain("models auth list --provider anthropic --agent AGENT_ID --json");
      expect(message).not.toMatch(/paste-|setup-token|SecretRef|Claude CLI|anthropic:|synthetic-/u);
    });
  },
);

it.each(["binding", "config order", "agent order", "agent order without key metadata"])(
  "does not assume a manual token wins over an API key selected by %s",
  async (selection) => {
    await using cache = createPluginCache();
    const provider = "anthropic";
    const manual = resolveDefaultTokenProfileId(provider);
    const bound = "anthropic:work";
    const order = { [provider]: [bound] };
    const cfg = applyAuthProfileConfig(
      {
        auth: {
          order: selection === "config order" ? order : undefined,
          profiles: selection === "agent order" ? { [bound]: { provider, mode: "api_key" } } : {},
        },
        models:
          selection === "binding"
            ? {
                providers: {
                  [provider]: {
                    baseUrl: "https://models.example.test/v1",
                    models: [],
                    apiKey: bound,
                  },
                },
              }
            : undefined,
      },
      { provider, profileId: manual, mode: "token" },
    );
    const selected = await resolveApiKeyForProviderCore({
      cfg,
      provider,
      store: {
        version: 1,
        order: selection.startsWith("agent order") ? order : undefined,
        profiles: {
          [manual]: { type: "token", provider, token: "synthetic-token" },
          [bound]: { type: "api_key", provider, key: "synthetic-bound" },
        },
      },
    });
    expect(selected.profileId).toBe(bound);
    withPluginCache(cache, () => {
      setRuntimeConfigSnapshot(cfg, cfg);
      const message = formatModelProviderSetup(provider);
      expect(message).toContain("Settings → Models");
      expect(message).toContain("models auth order get --provider anthropic --agent AGENT_ID");
      if (selection === "agent order without key metadata") {
        expect(message).toContain("models auth list --provider anthropic --agent AGENT_ID --json");
        expect(message).toContain("new sign-in");
      } else {
        expect(message).toContain("Replace");
        expect(message).not.toContain("setup-token");
      }
      expect(message).not.toMatch(/stop the Gateway|paste-|SecretRef|anthropic:|synthetic-/u);
    });
  },
);

it("retains both account sign-ins for an existing OAuth connection", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const config: OpenClawConfig = {
      models: {
        providers: {
          openai: { auth: "oauth", baseUrl: "https://models.example.test/v1", models: [] },
        },
      },
    };
    setRuntimeConfigSnapshot(config, config);
    const message = formatModelProviderSetup("openai");
    expect(message).toContain("Codex login");
    expect(message).toContain("Sign in with ChatGPT");
    expect(message).not.toMatch(/OpenAI API Key|paste-api-key|SecretRef/u);
  });
});

it("keeps regional setup ahead of generic key entry until an endpoint exists", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const provider = "qwen-token-plan";
    for (const id of [provider, "qwen-token-plan-cn"]) {
      const message = formatModelProviderSetup(id);
      expect(message).toContain("select Connect");
      expect(message).toContain("China");
      expect(message).not.toMatch(/paste-api-key|SecretRef|Find local models/u);
    }
    expect(formatModelProviderSetup(provider)).toContain("Global");
    const endpoint = { baseUrl: "https://models.example.test/v1", models: [] };
    const config = { models: { providers: { [provider]: endpoint } } };
    setRuntimeConfigSnapshot(config, config);
    const configured = formatModelProviderSetup(provider);
    expect(configured).toContain("paste-api-key --provider qwen-token-plan ");
    expect(configured).not.toContain("Find local models");
    const region = formatModelProviderSetup("qwen-token-plan-cn");
    expect(region).toContain("Find local models");
    expect(region).toContain("China");
    expect(region).not.toMatch(/select Connect|paste-api-key|SecretRef/u);
    expect(endpoint.baseUrl).toBe("https://models.example.test/v1");
  });
});

it.each([
  ["moonshot", "Moonshot API key (.ai)", "Moonshot API key (.cn)"],
  ["zai", "Z.AI API key", "Coding-Plan-CN"],
])("keeps the %s region wizard alongside generic key entry", async (provider, key, regional) => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const message = formatModelProviderSetup(provider);
    expect(message).toContain("select Connect");
    expect(message).toContain(key);
    expect(message).toContain("Find local models");
    expect(message).toContain(regional);
    expect(message).toContain(`paste-api-key --provider ${provider} `);
  });
});

it("keeps the unconfigured plan's region choices when its sibling already has an endpoint", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const config = {
      models: { providers: { qwen: { baseUrl: "https://models.example.test/v1", models: [] } } },
    };
    setRuntimeConfigSnapshot(config, config);
    const message = formatModelProviderSetup("qwen");
    expect(message).toContain("Qwen Token Plan (Global/Intl)");
    expect(message).toContain("Qwen Token Plan (China)");
    expect(message).toContain("existing endpoint");
    expect(message).not.toMatch(/pay-as-you-go|paste-api-key|SecretRef|Find local models/u);
    const region = formatModelProviderSetup("qwen-api-key-cn");
    expect(region).toContain("Coding Plan API Key for China");
    expect(region).toContain("Find local models");
    expect(region).not.toMatch(/existing endpoint|paste-api-key|SecretRef/u);
    expect(formatModelProviderSetup("modelstudio-api-key-cn")).toBe(region);
  });
});

it.each([
  ["moonshot", undefined, "select Connect"],
  ["moonshot", "https://api.moonshot.ai/v1", "select Connect"],
  ["moonshot", "https://api.moonshot.ai/v1/", "select Connect"],
  ["moonshot", "https://api.moonshot.cn/v1", "Find local models"],
  ["moonshot", "https://models.example.test/v1", "Find local models"],
  ["zai", "https://api.z.ai/api/paas/v4", "select Connect"],
] as const)("routes the %s login handoff for %s to %s", async (provider, baseUrl, control) => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const config = baseUrl
      ? { models: { providers: { [provider]: { baseUrl, models: [] } } } }
      : {};
    const method = `${provider}/${provider}-api-key`;
    const result = resolveProviderChannelLoginChoice(method, { config }, "handoff");
    assert(result.status === "resolved");
    expect(formatProviderLoginControlUiHandoff(result.choice)).toContain(control);
    setRuntimeConfigSnapshot(config, config);
    expect(formatModelProviderSetup(method)).toContain(control);
  });
});

it("keeps a configured API key on Connect when its sibling uses a different token", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const config = {
      models: { providers: { anthropic: { baseUrl: "https://models.example.test", models: [] } } },
    };
    const result = resolveProviderChannelLoginChoice("anthropic/apiKey", { config }, "handoff");
    assert(result.status === "resolved");
    expect(result.choice).not.toHaveProperty("quickApiKeySetup");
    expect(formatProviderLoginControlUiHandoff(result.choice)).toContain("select Connect");
    setRuntimeConfigSnapshot(config, config);
    expect(formatModelProviderSetup("anthropic/apiKey")).toContain(
      "paste-api-key --provider anthropic ",
    );
  });
});

it("respects an explicit regional method when only its sibling offers generic key entry", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const message = formatModelProviderSetup("moonshot-api-key-cn");
    expect(message).toContain("Find local models");
    expect(message).toContain("Moonshot API key (.cn)");
    expect(message).not.toMatch(/select Connect|paste-api-key|SecretRef/u);
    expect(formatModelProviderSetup("moonshot-api-key")).toContain(
      "paste-api-key --provider moonshot ",
    );
    const config = {
      models: { providers: { moonshot: { baseUrl: "https://api.moonshot.cn/v1", models: [] } } },
    };
    setRuntimeConfigSnapshot(config, config);
    const international = formatModelProviderSetup("moonshot-api-key");
    expect(international).toContain("Moonshot API key (.ai)");
    expect(international).toContain("Find local models");
    expect(international).not.toMatch(/paste-api-key|SecretRef|select Connect/u);
    const existing = formatModelProviderSetup("moonshot");
    expect(existing).toContain("existing endpoint");
    expect(existing).toContain("paste-api-key --provider moonshot ");
    expect(existing).not.toContain("Moonshot API key (.ai)");
  });
});

it.each(["fireworks-ai", "fireworks_ai"])(
  "keeps a configured %s endpoint separate from the official account",
  async (id) => {
    await using cache = createPluginCache();
    withPluginCache(cache, () => {
      expect(formatModelProviderSetup("fireworks-ai")).toContain(
        "paste-api-key --provider fireworks ",
      );
      const config = {
        models: {
          providers: { [id]: { baseUrl: "https://models.example.test/v1", models: [] } },
        },
      };
      setRuntimeConfigSnapshot(config, config);
      const message = formatModelProviderSetup(id);
      expect(message).toContain("endpoint");
      expect(message).not.toMatch(
        /paste-api-key|models\.providers\.fireworks\.apiKey|plugin install/u,
      );
      expect(formatModelProviderSetup("fireworks")).toContain(
        "paste-api-key --provider fireworks ",
      );
      expect(parseSystemAgentOperation(`connect ${id}`)).toEqual({
        kind: "model-setup",
        provider: id,
      });
      expect(guidance(undefined, config, id)).not.toMatch(/paste-api-key|plugin install/u);
    });
  },
);

it("does not treat a sibling's group as a credential owner for Moonshot", () => {
  const choices = [
    {
      provider: "kimi",
      groupId: "moonshot",
      method: "api-key",
      choiceId: "kimi-code-api-key",
      choiceLabel: "Kimi Coding API key",
      appGuidedSecret: true,
    },
  ] as const;
  const setup = (id: string, config: OpenClawConfig = {}) =>
    guidance("kimi-coding", config, id, [...choices]);
  expect(setup("kimi")).toContain("paste-api-key --provider kimi ");
  const missing = setup("moonshot");
  expect(missing).toContain("plugin install npm:@openclaw/moonshot-provider");
  expect(missing).not.toMatch(/--provider kimi|models\.providers\.kimi/u);
  const denied = setup("moonshot", { plugins: { deny: ["moonshot"] } });
  expect(denied).toContain("access policy");
  expect(denied).not.toMatch(/paste-api-key|SecretRef|plugin install/u);
});

it("only reuses sign-in for a catalog alias with one permitted owner and no separate endpoint", () => {
  const endpoint = { baseUrl: "https://models.example.test/v1", models: [] };
  const config = { plugins: { deny: ["disabled"] }, models: { providers: { custom: endpoint } } };
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: ["alpha", "beta", "disabled"].map((provider) => ({
      id: provider,
      providers: [provider],
      modelCatalog: {
        aliases: {
          [provider === "disabled" ? "offline" : "shared"]: { provider },
          ...(provider === "alpha"
            ? {
                short: { provider },
                alternate: { provider, api: "openai-responses" as const },
                custom: { provider },
                remote: { provider, baseUrl: endpoint.baseUrl },
              }
            : {}),
        },
      },
      providerAuthChoices: [
        {
          provider,
          method: "api-key",
          choiceId: `${provider}-key`,
          choiceLabel: provider,
          appGuidedSecret: true,
        },
      ],
    })),
  });
  withPluginMetadataSnapshotScope(
    snapshot,
    () => {
      setRuntimeConfigSnapshot(config, config);
      expect(formatModelProviderSetup("short")).toContain("paste-api-key --provider alpha ");
      for (const id of ["offline", "shared", "custom", "remote", "alternate"]) {
        expect(formatModelProviderSetup(id)).not.toMatch(/paste-api-key|SecretRef/u);
      }
    },
    { config, trustConfigIdentity: true },
  );
});

it("recognizes installed model providers and preserves channels with the same name", () => {
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "fixture", providers: ["custom-ai", "shared"], channels: ["shared"] }],
  });
  withPluginMetadataSnapshotScope(snapshot, () => {
    expect(parseSystemAgentOperation("connect custom-ai")).toEqual({
      kind: "model-setup",
      provider: "custom-ai",
    });
    expect(parseSystemAgentOperation("connect shared")).toEqual({
      kind: "channel-setup",
      channel: "shared",
    });
  });
});

it("resolves an installed provider alias to its canonical key path and protected input", () => {
  const message = guidance("fireworks", {}, "Fireworks AI");
  expect(message).toContain("fireworks API key");
  expect(message).toContain("select Connect on the provider’s card in the catalog");
  expect(message).toContain("Add account");
  expect(message).toContain("models.providers.fireworks.apiKey");
  expect(message).toContain(
    "openclaw models auth paste-api-key --provider fireworks --agent AGENT_ID",
  );
  expect(message).toContain("inherit credentials saved for `main`");
  expect(message).not.toContain("plugin install");
});

it("requires checking the selected agent for keys absent from shared config", () => {
  const message = guidance("fireworks", {
    agents: { entries: { main: {}, research: {} } },
  });
  const paste = message.indexOf("paste-api-key --provider fireworks --agent AGENT_ID");
  expect(paste).toBeGreaterThan(0);
  const beforePaste = message.slice(0, paste);
  expect(beforePaste).toContain("models auth list --provider fireworks --agent AGENT_ID --json");
  expect(beforePaste).toContain("models auth order get --provider fireworks --agent AGENT_ID");
  expect(beforePaste).toContain("can replace an existing key");
  expect(beforePaste).toContain("only if the agent has no saved account");
  expect(beforePaste).toContain("the Gateway has no shared key or SecretRef");
  expect(beforePaste).toContain("instead of pasting a key");
});

it("explains why a saved profile can still win after a provider SecretRef is saved", async () => {
  const provider = "fireworks";
  const profileId = "fireworks:existing";
  const cfg: OpenClawConfig = {
    models: {
      providers: {
        fireworks: {
          baseUrl: "https://models.example.test/v1",
          models: [],
          apiKey: { source: "store", provider: "default", id: "SAVED_KEY" },
        },
      },
    },
  };
  const reply = guidance(provider, cfg);
  const selected = await resolveApiKeyForProviderCore({
    cfg,
    provider,
    store: {
      version: 1,
      profiles: { [profileId]: { type: "api_key", provider, key: "synthetic-original" } },
    },
  });
  expect(selected.profileId).toBe(profileId);
  expect(reply).toContain("saved profile or environment key can take precedence");
  expect(reply).toContain("update the credential in use");
  expect(reply).not.toMatch(/paste-api-key|synthetic-original|SAVED_KEY|fireworks:existing/u);
});

it.each(["profile", "order"])(
  "does not infer the Models button from a Fireworks %s in shared config",
  (source) => {
    const provider = "fireworks";
    const profileId = "fireworks:manual";
    const config =
      source === "profile"
        ? applyAuthProfileConfig({}, { profileId, provider, mode: "api_key" })
        : { auth: { order: { [provider]: [profileId] } } };
    const reply = guidance(provider, config);
    expect(reply).toContain("models auth list --provider fireworks --agent AGENT_ID --json");
    expect(reply).toContain("choose Connect if shown, or Add account");
    expect(reply).toContain("Choosing API key can replace a shared key");
    expect(reply).toContain("For one saved key, choose Replace");
    expect(reply).not.toMatch(/paste-api-key|fireworks:manual|in the catalog/u);
  },
);

it.each(["byteplus", "volcengine"])(
  "keeps a shared %s login separate from endpoint credentials",
  async (provider) => {
    await using cache = createPluginCache();
    withPluginCache(cache, () => {
      const plan = provider + "-plan";
      const config: OpenClawConfig = {
        models: {
          providers: {
            [provider]: {
              baseUrl: "https://models.example.test/v1",
              models: [],
              apiKey: { source: "store", provider: "default", id: "SAVED_KEY" },
            },
            [plan]: { baseUrl: "https://models.example.test/plan", models: [] },
          },
        },
      };
      setRuntimeConfigSnapshot(config, config);
      expect(resolveProviderConfigSecretInput(config, plan).ref).toBeNull();
      expect(resolveProviderConfigSecretInput(config, provider).ref).toMatchObject({
        id: "SAVED_KEY",
      });
      // The default CLI writer rebinds the named provider, even when it has a SecretRef.
      const reply = formatModelProviderSetup(plan);
      expect(reply).toContain(`models auth list --provider ${provider} --agent AGENT_ID --json`);
      expect(reply).toContain("shared");
      expect(reply).not.toMatch(
        /paste-api-key|models\.providers\.|Replace|SAVED_KEY|select Connect/u,
      );
    });
  },
);

it("keeps an alias with its own key separate from the shared account", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const plan = "byteplus-plan";
    const shared = "paste-api-key --provider byteplus ";
    expect(formatModelProviderSetup(plan)).toContain("models auth list --provider byteplus ");
    expect(formatModelProviderSetup(plan)).not.toContain(shared);
    const config: OpenClawConfig = {
      models: {
        providers: {
          [plan]: {
            baseUrl: "https://models.example.test/plan",
            models: [],
            auth: "api-key",
            apiKey: { source: "env", provider: "default", id: "PLAN_KEY" },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(config, config);
    expect(shouldPreferExplicitConfigApiKeyAuth(config, plan)).toBe(true);
    const reply = formatModelProviderSetup(plan);
    expect(reply).toContain("own API key");
    expect(reply).not.toMatch(/paste-api-key|SecretRef|PLAN_KEY|select Connect/u);
    expect(formatModelProviderSetup("byteplus")).toContain(shared);
  });
});

it("keeps a named profile on an alias separate from the first shared key", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const plan = "byteplus-plan";
    const config: OpenClawConfig = {
      auth: { order: { byteplus: ["byteplus:work", "byteplus:plan"] } },
      models: {
        providers: {
          [plan]: {
            baseUrl: "https://models.example.test/plan",
            models: [],
            apiKey: "byteplus:plan",
          },
        },
      },
    };
    setRuntimeConfigSnapshot(config, config);
    const binding = resolveProviderEntryApiKeyProfileReference({
      cfg: config,
      provider: plan,
      store: {
        version: 1,
        profiles: {
          "byteplus:work": { type: "api_key", provider: "byteplus", key: "synthetic-work" },
          "byteplus:plan": { type: "api_key", provider: "byteplus", key: "synthetic-plan" },
        },
      },
    });
    expect(binding).toMatchObject({ kind: "profile", profileId: "byteplus:plan" });
    expect(shouldPreferExplicitConfigApiKeyAuth(config, plan)).toBe(false);
    const reply = formatModelProviderSetup(plan);
    expect(reply).toContain("Settings → Models");
    expect(reply).not.toMatch(/paste-api-key|SecretRef|byteplus:|select Connect/u);
    expect(formatModelProviderSetup("BytePlus Plan")).toBe(reply);
  });
});

it("keeps an alias without authentication separate from the shared account", async () => {
  await using cache = createPluginCache();
  withPluginCache(cache, () => {
    const config: OpenClawConfig = {
      models: {
        providers: {
          "byteplus-plan": {
            baseUrl: "https://models.example.test/plan",
            models: [],
            api: "openai-completions",
            auth: "none",
          },
        },
      },
    };
    setRuntimeConfigSnapshot(config, config);
    const reply = formatModelProviderSetup("byteplus-plan");
    expect(reply).toContain("without authentication");
    expect(reply).not.toMatch(/paste-api-key|SecretRef|select Connect/u);
    expect(formatModelProviderSetup("BytePlus Plan")).toBe(reply);
  });
});

it("resolves installed auth aliases without shadowing an explicit sign-in choice", () => {
  const config = {};
  const snapshot = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "xai",
        providers: ["xai"],
        providerAuthAliases: { "x-ai": "xai", "other-login": "xai" },
        providerAuthChoices: [
          {
            provider: "xai",
            method: "api-key",
            choiceId: "xai-api-key",
            choiceLabel: "xAI API key",
            appGuidedSecret: true,
          },
          {
            provider: "xai",
            method: "oauth",
            choiceId: "xai-oauth",
            choiceLabel: "xAI OAuth",
            appGuidedAuth: "device-code",
            credentialOnly: true,
            channelLogin: {},
          },
        ],
      },
      {
        id: "other",
        providers: ["other"],
        providerAuthChoices: [
          {
            provider: "other",
            method: "api-key",
            choiceId: "other-login",
            choiceLabel: "Other key",
            appGuidedSecret: true,
          },
        ],
      },
    ],
  });
  withPluginMetadataSnapshotScope(
    snapshot,
    () => {
      setRuntimeConfigSnapshot(config, config);
      expect(parseSystemAgentOperation("connect x-ai")).toEqual({
        kind: "model-setup",
        provider: "x-ai",
      });
      const message = formatModelProviderSetup("x-ai");
      expect(message).toContain("xAI OAuth");
      expect(message).toContain("paste-api-key --provider xai ");
      expect(formatModelProviderSetup("xai-oauth")).not.toContain("paste-api-key");
      expect(formatModelProviderSetup("other-login")).toContain("paste-api-key --provider other ");
    },
    { config, trustConfigIdentity: true },
  );
});

it("warns that a setup wizard can change the selected model", () => {
  const config = { agents: { defaults: { model: "existing/default" } } };
  const message = guidance("local", config, "local", [
    { provider: "local", method: "custom", choiceId: "local", choiceLabel: "Local server" },
  ]);
  expect(message).toContain("Find local models");
  expect(message).toContain("setup wizard can change the selected model");
  expect(message).not.toContain("does not switch");
  expect(config.agents.defaults.model).toBe("existing/default");
});

it("uses the authored provider key for a saved reference and the provider id for login", () => {
  const endpoint = { baseUrl: "https://models.example.test/v1", models: [] };
  const message = guidance("fireworks", { models: { providers: { Fireworks: endpoint } } });
  expect(message).toContain("models.providers.Fireworks.apiKey");
  expect(message).not.toContain("models.providers.fireworks.apiKey");
  expect(message).toContain("paste-api-key --provider fireworks ");
});

it.each(["Fireworks", "fireworks"])(
  "withholds key shortcuts for duplicate entries starting with %s",
  (first) => {
    const second = first === "Fireworks" ? "fireworks" : "Fireworks";
    const endpoint = { baseUrl: "https://models.example.test/v1", models: [] };
    const providers = {
      [first]: endpoint,
      [second]: { ...endpoint, baseUrl: "https://other.example.test/v1" },
    };
    const message = guidance("fireworks", { models: { providers } });
    expect(message).toContain("Settings");
    expect(message).not.toMatch(/paste-api-key|SecretRef/u);
  },
);

it("keeps a connection with another sign-in method out of API key setup", () => {
  const message = guidance("fireworks", {
    models: {
      providers: {
        Fireworks: { auth: "oauth", baseUrl: "https://models.example.test/v1", models: [] },
      },
    },
  });
  expect(message).toContain("another sign-in method");
  expect(message).not.toMatch(/paste-api-key|SecretRef/u);
});

it.each([
  ["inline", "synthetic-shared-key"],
  ["reference", { source: "store", provider: "default", id: "SAVED_KEY" }],
] as const)("directs an existing shared provider key to the Gateway settings (%s)", (_, apiKey) => {
  const providers = {
    Fireworks: { baseUrl: "https://models.example.test/v1", models: [], apiKey },
  };
  const message = guidance("fireworks", {
    agents: { entries: { main: {}, research: {} } },
    models: { providers },
  });
  expect(message).toContain("for all agents");
  expect(message).toContain("Settings → Models");
  expect(message).toContain("Replace");
  expect(message).toContain("Set API key → Choose account");
  expect(message).toContain("Add account");
  expect(message).not.toMatch(
    /select Connect|paste-api-key|SecretRef|SAVED_KEY|synthetic-shared-key/u,
  );
  const single = guidance("fireworks", { models: { providers } });
  expect(single).toContain("sign-in method");
  expect(single).not.toMatch(/for all agents|paste-api-key|synthetic-shared-key|SAVED_KEY/u);
});

it("offers a saved key for a custom provider only after its endpoint exists", () => {
  const id = "custom-provider";
  const path = `models.providers.${id}.apiKey`;
  const config = {
    models: { providers: { [id]: { baseUrl: "https://example.test/v1", models: [] } } },
  };
  expect(guidance(id)).not.toContain(path);
  expect(guidance(id, config)).toContain(path);
});

it("offers a reviewable install for a missing official provider", () => {
  const message = guidance();
  const command = message.match(/`(plugin install [^`]+)`/u)?.[1];
  const parsed = parseSystemAgentOperation(command ?? "");
  assert(parsed.kind === "plugin-install");
  expect(parsed.spec).toBe("npm:@openclaw/fireworks-provider");
  const plan = resolvePluginInstallSourcePlan({ raw: parsed.spec, mode: "install" });
  assert(plan.ok);
  expect(plan.request).toEqual({
    source: "npm",
    spec: "@openclaw/fireworks-provider",
    mode: "install",
  });
  for (const url of ["https://clawhub.ai", "https://registry.example.test"]) {
    expect(resolveManagedPluginInstallRequest(plan.request, [], url)).toMatchObject({
      source: "npm",
      expectedPluginId: "fireworks",
      trustedSourceLinkedOfficialInstall: true,
    });
  }
  expect(message).not.toContain("paste-api-key");
});

it("keeps official plugin recovery when an endpoint remains configured", () => {
  const models = {
    providers: { fireworks: { baseUrl: "https://api.fireworks.ai/inference/v1", models: [] } },
  };
  const message = guidance(undefined, { models }, "fireworks");
  expect(message).toContain("plugin install npm:@openclaw/fireworks-provider");
  const denied = guidance(undefined, { models, plugins: { deny: ["fireworks"] } }, "fireworks");
  expect(denied).toContain("access policy");
  expect(denied).not.toMatch(/plugin install|paste-api-key|SecretRef/u);
});

it("does not pick a credential owner for a family with different providers", () => {
  const message = guidance("family", {}, "family", [
    {
      provider: "family",
      groupId: "family",
      method: "local",
      choiceId: "local",
      choiceLabel: "Server",
      appGuidedDiscovery: true,
    },
    {
      provider: "family-cloud",
      groupId: "family",
      method: "api-key",
      choiceId: "cloud",
      choiceLabel: "Cloud",
      appGuidedSecret: true,
    },
  ]);
  expect(message).toContain("Find local models");
  expect(message).toContain("select Connect");
  expect(message).not.toContain("paste-api-key");
});

it.each(["comfy", "voyage"])("does not offer a model login install for %s", (id) => {
  const message = guidance(undefined, {}, id);
  expect(message).toContain("No sign-in option");
  expect(message).not.toMatch(/plugin install|select Connect/u);
});

it.each([true, false])("routes ambiguous local methods with cloud available = %s", (cloud) => {
  const local = {
    provider: "fixture",
    method: "local",
    choiceId: "local",
    choiceLabel: "Local server",
    appGuidedDiscovery: true,
  } as const;
  const second = cloud
    ? {
        provider: "fixture",
        method: "api-key",
        choiceId: "cloud",
        choiceLabel: "Cloud",
        appGuidedSecret: true as const,
      }
    : { ...local, method: "server", choiceId: "server", choiceLabel: "Another server" };
  const message = guidance("fixture", {}, "fixture", [local, second]);
  expect(message).toContain("Find local models");
  expect(message.includes("select Connect")).toBe(cloud);
});

it.each(["fireworks", undefined])("honors plugin policy with provider %s", (installed) => {
  const message = guidance(installed, { plugins: { deny: ["fireworks"] } });
  expect(message).toContain("access policy");
  expect(message).not.toMatch(/plugin install|paste-api-key/u);
});

it("does not repeat an unrecognized provider as a command or a path", () => {
  const message = guidance(undefined, {}, "unknown-provider --flag");
  expect(message).toContain("No sign-in option matched");
  expect(message).not.toContain("unknown-provider");
});
