import { describe, expect, it } from "vitest";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "../../agents/auth-profiles/oauth-refresh-marker.js";
import type { AuthProfileStore, OAuthCredential } from "../../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { retainPublishedModelsList } from "./chat-metadata-model-list.js";

const PROFILE_ID = "google:111111111111111111111";
const SIBLING_PROFILE_ID = "anthropic:default";

function makeOAuthCredential(overrides: Partial<OAuthCredential> = {}): OAuthCredential {
  return {
    type: "oauth",
    provider: "Google",
    access: "access-token-1",
    refresh: "refresh-token-1",
    expires: 1_800_000_000_000,
    email: "user@example.test",
    accountId: "111111111111111111111",
    ...overrides,
  };
}

function makePublishedList(): ModelsListResult {
  return {
    models: [
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google" },
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
    ],
    decisionModels: [
      {
        id: "gemini-2.5-flash-lite",
        name: "Gemini Flash-Lite",
        provider: "google",
        pluginId: "google",
      },
    ],
    providerOutcomes: [
      { provider: "google", status: "ready" },
      { provider: "anthropic", status: "ready" },
    ],
    pendingProviders: ["google", "anthropic"],
    modelSelectionPolicy: { restricted: true, defaultModel: "google/gemini-2.5-pro" },
  };
}

function makeSource(authStore: AuthProfileStore, config: OpenClawConfig = {}) {
  return {
    config,
    agentId: "main",
    authStore,
    providerPlugins: new Map<string, readonly string[]>([
      ["google", ["google"]],
      ["anthropic", ["anthropic"]],
    ]),
  };
}

function makeStore(googleProfile?: AuthProfileStore["profiles"][string]): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      ...(googleProfile ? { [PROFILE_ID]: googleProfile } : {}),
      [SIBLING_PROFILE_ID]: { type: "api_key", provider: "anthropic", key: "first" },
    },
  };
}

describe("retainPublishedModelsList", () => {
  it("keeps an identified OAuth provider's rows and defaultModel across pending refresh fences and token rotation", () => {
    const published = makePublishedList();
    const initial = makeOAuthCredential();
    const previous = makeSource(makeStore(initial));
    const pendingFence = createOAuthRefreshFence({ profileId: PROFILE_ID, credential: initial });
    const rotated = makeOAuthCredential({
      access: "access-token-2",
      refresh: "refresh-token-2",
      expires: 1_800_003_600_000,
      idToken: "id-token-2",
      dpop: {
        jwk: { kty: "EC", crv: "P-256", x: "x-coord", y: "y-coord", d: "d-coord" },
        nonce: "nonce-2",
      },
      copyToAgents: true,
    });

    for (const nextProfile of [pendingFence, rotated]) {
      const retained = retainPublishedModelsList(published, previous, {
        config: previous.config,
        agentId: previous.agentId,
        authStore: makeStore(nextProfile),
      });
      expect(retained.models.map((m) => m.id)).toEqual(["gemini-2.5-pro", "claude-sonnet-4-6"]);
      expect(retained.decisionModels?.map((m) => m.id)).toEqual(["gemini-2.5-flash-lite"]);
      expect(retained.providerOutcomes?.map((o) => o.provider)).toEqual(["google", "anthropic"]);
      expect(retained.pendingProviders).toEqual(["google", "anthropic"]);
      expect(retained.modelSelectionPolicy).toEqual({
        restricted: true,
        defaultModel: "google/gemini-2.5-pro",
      });
    }
  });

  it("drops the provider's rows and clears defaultModel when sign-in identity or usability changes", () => {
    const published = makePublishedList();
    const initial = makeOAuthCredential();
    const previous = makeSource(makeStore(initial));
    const pendingFence = createOAuthRefreshFence({ profileId: PROFILE_ID, credential: initial });

    const invalidatingStores: Array<[AuthProfileStore, AuthProfileStore]> = [
      [previous.authStore, makeStore(createFailedOAuthRefreshFence(pendingFence))],
      [previous.authStore, makeStore(makeOAuthCredential({ accountId: "222", access: "next" }))],
      [
        previous.authStore,
        makeStore(makeOAuthCredential({ email: "other@example.test", access: "next" })),
      ],
      [previous.authStore, makeStore(undefined)],
      [
        previous.authStore,
        {
          version: 1,
          profiles: {
            ...previous.authStore.profiles,
            "google:second": makeOAuthCredential({ accountId: "333", email: "two@example.test" }),
          },
        },
      ],
      [
        makeStore({ type: "api_key", provider: "google", key: "first" }),
        makeStore({ type: "api_key", provider: "google", key: "second" }),
      ],
      [
        makeStore({ type: "oauth", provider: "google", access: "a1", refresh: "r1", expires: 2 }),
        makeStore({ type: "oauth", provider: "google", access: "a2", refresh: "r1", expires: 3 }),
      ],
    ];

    for (const [prevStore, nextStore] of invalidatingStores) {
      const src = makeSource(prevStore);
      const result = retainPublishedModelsList(published, src, {
        config: src.config,
        agentId: src.agentId,
        authStore: nextStore,
      });
      expect(result.models.map((m) => m.id)).toEqual(["claude-sonnet-4-6"]);
      expect(result.decisionModels).toEqual([]);
      expect(result.providerOutcomes?.map((o) => o.provider)).toEqual(["anthropic"]);
      expect(result.pendingProviders).toEqual(["anthropic"]);
      expect(result.modelSelectionPolicy).toEqual({ restricted: true, defaultModel: null });
    }
  });
});
