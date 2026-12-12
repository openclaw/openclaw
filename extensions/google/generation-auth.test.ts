import type { IncomingHttpHeaders } from "node:http";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveGoogleGenerationApiKey } from "./generation-auth.js";
import { googleMusicGenerationProvider } from "./music-generation-provider.js";
import { googleVideoGenerationProvider } from "./video-generation-provider.js";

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

  it.each(["music", "video"])("replaces SDK header defaults on %s requests", async (kind) => {
    const received: IncomingHttpHeaders[] = [];
    const headers = {
      "content-type": "application/json; charset=utf-8",
      "user-agent": "media-client",
      "x-tenant": "studio",
    };
    await withServer(
      (req, res) => {
        req.resume();
        received.push(req.headers);
        if (kind === "music" && received.length === 1) {
          res.writeHead(200, { "Content-Type": "application/json" }).end('{"candidates":[]}');
          return;
        }
        res.writeHead(400).end(`request captured for ${req.headers["x-tenant"]}`);
      },
      async (baseUrl) => {
        const google = {
          baseUrl,
          models: [],
          headers: { ...headers, Authorization: "Bearer default" },
          request: { auth: { mode: "authorization-bearer" as const, token: "override" } },
        };
        const req = {
          ...request({ [KEY_PROFILE]: keyCredential() }),
          cfg: { models: { providers: { google } } },
          provider: "google",
          prompt: "ocean",
        };
        const result =
          kind === "music"
            ? googleMusicGenerationProvider.generateMusic({ ...req, model: "lyria" })
            : googleVideoGenerationProvider.generateVideo({ ...req, model: "veo" });
        await expect(result).rejects.toMatchObject({
          status: 400,
          message: expect.stringContaining("request captured"),
        });
        await expect(result).rejects.not.toThrow("studio");
      },
    );
    expect(received).toHaveLength(kind === "music" ? 2 : 1);
    for (const sent of received) {
      expect(sent).toMatchObject({ ...headers, authorization: "Bearer override" });
      expect(sent["x-goog-api-key"]).toBeUndefined();
    }
  });

  it("blocks a Google SDK redirect to another origin", async () => {
    let followed = false;
    let nativeKey: string | string[] | undefined;
    await withServer(
      (_req, res) => {
        followed = true;
        res.writeHead(400).end("unexpected destination");
      },
      async (target) =>
        withServer(
          (req, res) => {
            req.resume();
            nativeKey = req.headers["x-goog-api-key"];
            res.writeHead(307, { Location: target }).end();
          },
          async (baseUrl) => {
            const google = { baseUrl, models: [], headers: { "X-Tenant": "studio" } };
            await expect(
              googleMusicGenerationProvider.generateMusic({
                ...request({ [KEY_PROFILE]: keyCredential() }),
                cfg: { models: { providers: { google } } },
                provider: "google",
                model: "lyria",
                prompt: "ocean",
              }),
            ).rejects.toThrow(/redirect/i);
          },
        ),
    );
    expect(nativeKey).toBe("gemini-api-key");
    expect(followed).toBe(false);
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
});
