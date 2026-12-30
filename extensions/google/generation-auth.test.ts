import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveGoogleGenerationApiKey } from "./generation-auth.js";

const PLAN_PROFILE = "google:plan-account";
const KEY_PROFILE = "google:gemini-key";

const planCredential = () => ({
  type: "oauth" as const,
  provider: "google",
  access: "plan-access-token",
  refresh: "plan-refresh-token",
  expires: Date.now() + 60 * 60 * 1000,
  accountId: "account-sub",
});

const keyCredential = () => ({
  type: "api_key" as const,
  provider: "google",
  key: "gemini-api-key",
});

function request(
  profiles: Record<string, ReturnType<typeof planCredential | typeof keyCredential>>,
) {
  return {
    cfg: {},
    agentDir: "/nonexistent-agent-dir",
    authStore: { version: 1, profiles },
  };
}

describe("Google generation credentials", () => {
  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["image-generation", "music-generation", "video-generation"] as const)(
    "uses the Gemini API key instead of the plan sign-in for %s",
    async (capability) => {
      await expect(
        resolveGoogleGenerationApiKey(
          request({ [PLAN_PROFILE]: planCredential(), [KEY_PROFILE]: keyCredential() }),
          capability,
        ),
      ).resolves.toBe("gemini-api-key");
    },
  );

  it("uses the environment Gemini API key instead of the plan sign-in", async () => {
    vi.stubEnv("GEMINI_API_KEY", "environment-gemini-api-key");
    await expect(
      resolveGoogleGenerationApiKey(
        request({ [PLAN_PROFILE]: planCredential() }),
        "image-generation",
      ),
    ).resolves.toBe("environment-gemini-api-key");
  });

  it.each(["environment", "provider config"] as const)(
    "uses a Gemini API key from %s for generation with a plan-only auth order",
    async (source) => {
      const apiKey = "direct-gemini-api-key";
      const directKeyConfig =
        source === "provider config"
          ? {
              models: {
                providers: {
                  google: {
                    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
                    apiKey,
                    models: [],
                  },
                },
              },
            }
          : {};
      if (source === "environment") {
        vi.stubEnv("GEMINI_API_KEY", apiKey);
      }

      await expect(
        resolveGoogleGenerationApiKey(
          {
            ...request({ [PLAN_PROFILE]: planCredential(), [KEY_PROFILE]: keyCredential() }),
            cfg: { ...directKeyConfig, auth: { order: { google: [PLAN_PROFILE] } } },
          },
          "image-generation",
        ),
      ).resolves.toBe(apiKey);
    },
  );

  it("finds no credential for generation on a plan sign-in alone", async () => {
    await expect(
      resolveGoogleGenerationApiKey(
        request({ [PLAN_PROFILE]: planCredential() }),
        "image-generation",
      ),
    ).rejects.toThrow('No API key found for provider "google"');
  });
  it("does not use a stored Gemini key omitted from an explicit plan-only auth order", async () => {
    const params = request({ [PLAN_PROFILE]: planCredential(), [KEY_PROFILE]: keyCredential() });
    await expect(
      resolveGoogleGenerationApiKey(
        { ...params, cfg: { auth: { order: { google: [PLAN_PROFILE] } } } },
        "image-generation",
      ),
    ).rejects.toThrow('No API key found for provider "google"');
    await expect(
      resolveGoogleGenerationApiKey(
        { ...params, cfg: { auth: { order: { google: [KEY_PROFILE] } } } },
        "image-generation",
      ),
    ).resolves.toBe("gemini-api-key");
  });
});
