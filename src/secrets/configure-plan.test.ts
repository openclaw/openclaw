import { describe, expect, it } from "vitest";
import { createAuthProfileStoreFixture } from "../agents/auth-profiles/credential-fixtures.test-support.js";
import {
  buildTalkTestProviderConfig,
  TALK_TEST_PROVIDER_API_KEY_PATH,
  TALK_TEST_PROVIDER_ID,
} from "../test-utils/talk-test-provider.js";
import {
  buildConfigureCandidatesForScope,
  buildSecretsConfigurePlan,
  collectConfigureProviderChanges,
  hasConfigurePlanChanges,
} from "./configure-plan.js";

const envRef = (id: string) => ({ source: "env" as const, provider: "default", id });

describe("secrets configure plan helpers", () => {
  it("collects provider upserts and deletes", () => {
    const envProvider = { source: "env" } as const;
    const original = { secrets: { providers: { default: envProvider, legacy: envProvider } } };
    const next = {
      secrets: {
        providers: {
          default: { ...envProvider, allowlist: ["OPENAI_API_KEY"] },
          modern: envProvider,
        },
      },
    };

    const changes = collectConfigureProviderChanges({ original, next });
    expect(Object.keys(changes.upserts).toSorted()).toEqual(["default", "modern"]);
    expect(changes.deletes).toEqual(["legacy"]);
  });

  it("captures existing refs for prefilled configure prompts", () => {
    const candidates = buildConfigureCandidatesForScope({
      config: {
        ...buildTalkTestProviderConfig(envRef("TALK_API_KEY")),
        channels: { telegram: { botToken: "token" }, nostr: { privateKey: "nostr-private-key" } },
      },
      authProfiles: {
        agentId: "main",
        store: createAuthProfileStoreFixture({
          "openai:default": {
            type: "api_key",
            provider: "openai",
            keyRef: envRef("OPENAI_API_KEY"),
          },
        }),
      },
    });

    expect(candidates.map(({ path, existingRef }) => [path, existingRef])).toStrictEqual(
      expect.arrayContaining([
        ["profiles.openai:default.key", envRef("OPENAI_API_KEY")],
        [TALK_TEST_PROVIDER_API_KEY_PATH, envRef("TALK_API_KEY")],
        ["channels.telegram.botToken", undefined],
        ["channels.nostr.privateKey", undefined],
      ]),
    );
  });

  it("reports configure change presence and builds deterministic plan shape", () => {
    const target = {
      type: "talk.providers.*.apiKey",
      path: TALK_TEST_PROVIDER_API_KEY_PATH,
      pathSegments: ["talk", "providers", TALK_TEST_PROVIDER_ID, "apiKey"],
      label: TALK_TEST_PROVIDER_API_KEY_PATH,
      configFile: "openclaw.json" as const,
      expectedResolvedValue: "string" as const,
      providerId: TALK_TEST_PROVIDER_ID,
      ref: envRef("TALK_API_KEY"),
    };
    const selected = new Map([[target.path, target]]);
    const providerChanges = { upserts: { default: { source: "env" as const } }, deletes: [] };
    expect(hasConfigurePlanChanges({ selectedTargets: selected, providerChanges })).toBe(true);

    const plan = buildSecretsConfigurePlan({
      selectedTargets: selected,
      providerChanges,
    });
    expect([plan.targets.map((entry) => entry.path), plan.providerUpserts, plan.options]).toEqual([
      [TALK_TEST_PROVIDER_API_KEY_PATH],
      { default: { source: "env" } },
      {
        scrubEnv: true,
        scrubAuthProfilesForProviderTargets: true,
        scrubLegacyAuthJson: false,
      },
    ]);
  });
});

it("offers sensitive MCP headers and explicit routing refs but preserves benign constants", () => {
  const candidates = buildConfigureCandidatesForScope({
    config: {
      mcp: {
        servers: {
          local: {
            command: "example",
            env: {
              API_KEY: "synthetic-plaintext",
              REGION: "us-west",
              COUNT: 3,
              ROUTE: envRef("MCP_ROUTE"),
            },
          },
          docs: {
            url: "https://mcp.example.test",
            headers: {
              Authorization: "Bearer synthetic",
              "X-Region": "us-west",
              "X-Route": envRef("MCP_ROUTE"),
              "X-Retry": 3,
              "X-Enabled": true,
            },
          },
        },
      },
    },
  });
  expect(
    candidates
      .filter((candidate) => candidate.path.startsWith("mcp."))
      .map(({ path, existingRef }) => [path, existingRef]),
  ).toEqual([
    ["mcp.servers.docs.headers.Authorization", undefined],
    ["mcp.servers.docs.headers.X-Route", envRef("MCP_ROUTE")],
    ["mcp.servers.local.env.API_KEY", undefined],
    ["mcp.servers.local.env.ROUTE", envRef("MCP_ROUTE")],
  ]);
});
