import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "./auth-profiles/oauth-refresh-marker.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveModelCandidateChain } from "./model-fallback-candidates.js";
import { prepareModelFallbackRateLimit } from "./model-fallback-rate-limit.js";

it.each(["expired-token", "failed-refresh"] as const)(
  "does not shorten primary recovery for a backup with a %s account",
  (failure) => {
    const provider = "pin-recovery-fixture";
    const profileId = `${provider}:backup`;
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      models: {
        providers: {
          [provider]: {
            api: "openai-completions",
            apiKey: "synthetic-primary-key",
            auth: "api-key",
            baseUrl: "https://pin-recovery.invalid/v1",
            models: ["primary", "backup"].map((id) => ({
              id,
              name: id,
              reasoning: false,
              input: ["text" as const],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 16000,
              maxTokens: 1000,
            })),
          },
        },
      },
    };
    const candidates = resolveModelCandidateChain({
      cfg,
      provider,
      model: "primary",
      fallbacksOverride: [`${provider}/backup@${profileId}`],
      manifestPlugins: [],
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]:
          failure === "expired-token"
            ? { type: "token", provider, token: "synthetic-expired-token", expires: 1 }
            : createFailedOAuthRefreshFence(
                createOAuthRefreshFence({
                  profileId,
                  credential: {
                    type: "oauth",
                    provider,
                    access: "synthetic-access",
                    refresh: "synthetic-refresh",
                    expires: 1,
                  },
                }),
              ),
      },
    };
    const prepare = () => prepareModelFallbackRateLimit(candidates, { cfg, authStore: store });
    expect(prepare().isFinalAttempt(candidates, 0, new Set())).toBe(true);
    store.profiles[profileId] = { type: "token", provider, token: "synthetic-reconnected-token" };
    expect(prepare().isFinalAttempt(candidates, 0, new Set())).toBe(false);
  },
);
