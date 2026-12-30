import { describe, expect, it } from "vitest";
import {
  createAuthProfileStoreFixture,
  createOAuthRefreshCredential,
} from "./credential-fixtures.test-support.js";
import { resolveAuthProfileDisplayLabel } from "./display.js";
import { resolveAuthProfileMetadata } from "./identity.js";

describe("resolveAuthProfileDisplayLabel", () => {
  it("prefers displayName over email metadata", () => {
    const label = resolveAuthProfileDisplayLabel({
      cfg: {
        auth: {
          profiles: {
            "openai:id-abc": {
              provider: "openai",
              mode: "oauth",
              displayName: "Work account",
              email: "work@example.com",
            },
          },
        },
      },
      store: createAuthProfileStoreFixture({}),
      profileId: "openai:id-abc",
    });

    expect(label).toBe("openai:id-abc (Work account)");
  });

  it.each<{
    displayName?: string;
    configured?: string;
    metadata?: Record<string, string>;
    expected: string;
  }>([
    { displayName: "OpenRouter user_synthetic", expected: "OpenRouter" },
    { displayName: "OpenRouter OAuth", expected: "OpenRouter OAuth" },
    {
      displayName: "OpenRouter OAuth",
      metadata: { authFlow: "oauth-pkce" },
      expected: "OpenRouter",
    },
    { displayName: "Work user_synthetic", expected: "Work user_synthetic" },
    {
      displayName: "OpenRouter user_ProductionEngineeringTeam01",
      expected: "OpenRouter user_ProductionEngineeringTeam01",
    },
    {
      displayName: "OpenRouter user_support",
      metadata: {},
      expected: "OpenRouter user_support",
    },
    {
      displayName: "OpenRouter user_synthetic",
      configured: "OpenRouter user_synthetic",
      expected: "OpenRouter",
    },
    {
      displayName: "OpenRouter user_synthetic",
      configured: "OpenRouter user_2previousPreviousPrevious00",
      expected: "OpenRouter",
    },
    {
      displayName: "OpenRouter user_synthetic",
      configured: "OpenRouter user_support",
      expected: "OpenRouter user_support",
    },
    { displayName: "OpenRouter user_synthetic", configured: "Team", expected: "Team" },
  ])("shows OpenRouter account $displayName (config: $configured) as $expected", (testCase) => {
    const label = resolveAuthProfileDisplayLabel({
      cfg: {
        auth: {
          profiles: {
            "openrouter:default": {
              provider: "openrouter",
              mode: "api_key",
              displayName: testCase.configured,
            },
          },
        },
      },
      store: createAuthProfileStoreFixture({
        "openrouter:default": {
          type: "api_key",
          provider: "openrouter",
          key: "synthetic-key",
          displayName: testCase.displayName,
          metadata: testCase.metadata ?? { authFlow: "oauth-pkce", userId: "user_synthetic" },
        },
      }),
      profileId: "openrouter:default",
    });

    expect(label).toBe(`openrouter:default (${testCase.expected})`);
  });

  it("keeps a cleared OpenRouter account name empty", () => {
    const signIn = (displayName?: string) => ({
      type: "api_key" as const,
      provider: "openrouter",
      key: "synthetic-key",
      displayName,
      metadata: { authFlow: "oauth-pkce", userId: "user_synthetic" },
    });
    const store = createAuthProfileStoreFixture({
      "openrouter:cleared": signIn(),
      "openrouter:default": signIn("OpenRouter"),
    });
    expect(
      Object.keys(store.profiles).map(
        (profileId) => resolveAuthProfileMetadata({ store, profileId }).displayName,
      ),
    ).toEqual([undefined, "OpenRouter"]);
  });

  it("numbers OpenRouter sign-ins without a name of their own", () => {
    const signIn = (displayName: string, userId: string) => ({
      type: "api_key" as const,
      provider: "openrouter",
      key: "synthetic-key",
      displayName,
      metadata: { authFlow: "oauth-pkce", userId },
    });
    const store = createAuthProfileStoreFixture({
      "openrouter:default": signIn("OpenRouter user_a", "user_a"),
      "openrouter:named": signIn("OpenRouter 1", "user_b"),
      "openrouter:setup-new": signIn("OpenRouter", "user_c"),
    });
    const cfg = {
      auth: {
        profiles: { "openrouter:setup-new": { provider: "openrouter", mode: "api_key" as const } },
      },
    };
    expect(
      Object.keys(store.profiles).map((profileId) =>
        resolveAuthProfileDisplayLabel({ cfg, store, profileId }),
      ),
    ).toEqual([
      "openrouter:default (OpenRouter 3)",
      "openrouter:named (OpenRouter 1)",
      "openrouter:setup-new (OpenRouter 2)",
    ]);
  });

  it("does not synthesize bogus labels when no human metadata exists", () => {
    const label = resolveAuthProfileDisplayLabel({
      store: createAuthProfileStoreFixture({
        "openai:id-abc": createOAuthRefreshCredential(),
      }),
      profileId: "openai:id-abc",
    });

    expect(label).toBe("openai:id-abc");
  });
});
