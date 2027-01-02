import os from "node:os";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import { buildElevenLabsSpeechProvider } from "./speech-provider-factory.js";

it.each([3, 501])("lists all %i workspace voices through the paginated API", async (count) => {
  const voices = Array.from({ length: count }, (_, index) => ({
    voice_id: `voice${index}`,
    name: `Voice ${index}`,
  }));
  await withServer(
    (request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (
        request.headers["xi-api-key"] !== "test-key" ||
        (url.pathname !== "/v2/voices" && !(url.pathname === "/v1/voices" && count <= 500))
      ) {
        response.writeHead(400);
        response.end("Legacy listing cannot serve this workspace");
        return;
      }
      const start = Number(url.searchParams.get("next_page_token") ?? 0);
      const size = Math.min(Number(url.searchParams.get("page_size") ?? 10), 100);
      const next = start + size;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          voices: voices.slice(start, next),
          has_more: next < count,
          next_page_token: next < count ? String(next) : null,
        }),
      );
    },
    async (baseUrl) => {
      const provider = buildElevenLabsSpeechProvider({ formatErrorMessage });
      await expect(
        provider.listVoices?.({ apiKey: "test-key", baseUrl, timeoutMs: 5_000 }),
      ).resolves.toEqual(voices.map(({ voice_id, name }) => ({ id: voice_id, name })));
    },
  );
});

it("uses a saved credential after explicit, configured, environment and shell-profile keys", async () => {
  const { writeFile } = await import("node:fs/promises");
  const path = await import("node:path");
  const { withOpenClawTestState } = await import("openclaw/plugin-sdk/test-state");
  await withOpenClawTestState(
    {
      layout: "home",
      env: {
        ELEVENLABS_API_KEY: undefined,
        XI_API_KEY: undefined,
      },
    },
    async (state) => {
      const cfg = { tts: { providers: { elevenlabs: {} } } };
      await state.writeConfig(cfg);
      const provider = buildElevenLabsSpeechProvider({ formatErrorMessage });
      const auth = await import("openclaw/plugin-sdk/provider-auth");
      const probe = vi.spyOn(auth, "isProviderAuthProfileConfiguredAsync");
      const chosen = {
        cfg,
        agentDir: state.agentDir("main"),
        providerConfig: {},
        timeoutMs: 1_000,
        selectedExplicitly: true,
      };
      try {
        await expect(provider.isConfiguredAsync?.(chosen)).resolves.toBe(false);
        expect(await provider.resolveSavedApiKey?.(chosen)).toBeUndefined();
        expect(probe).toHaveBeenCalledOnce();
      } finally {
        probe.mockRestore();
      }
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "elevenlabs:manual": {
            type: "api_key",
            provider: "elevenlabs",
            key: "saved-profile-key",
          },
        },
      });
      vi.spyOn(os, "homedir").mockReturnValue(state.home);
      let expectedKey = "saved-profile-key";
      await withServer(
        (request, response) => {
          const authorized = request.headers["xi-api-key"] === expectedKey;
          response.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              voices: authorized ? [{ voice_id: "saved-voice", name: "Saved voice" }] : [],
              has_more: false,
            }),
          );
        },
        async (baseUrl) => {
          const list = (overrides: Record<string, unknown> = {}) =>
            provider.listVoices?.({ cfg, baseUrl, timeoutMs: 5_000, ...overrides });

          await expect(list()).resolves.toEqual([{ id: "saved-voice", name: "Saved voice" }]);

          expectedKey = "explicit-request-key";
          await expect(list({ apiKey: "explicit-request-key" })).resolves.toEqual([
            { id: "saved-voice", name: "Saved voice" },
          ]);

          expectedKey = "configured-key";
          await expect(list({ providerConfig: { apiKey: "configured-key" } })).resolves.toEqual([
            { id: "saved-voice", name: "Saved voice" },
          ]);
          expectedKey = "saved-profile-key";

          vi.stubEnv("ELEVENLABS_API_KEY", "env-key");
          expectedKey = "env-key";
          await expect(list()).resolves.toEqual([{ id: "saved-voice", name: "Saved voice" }]);
          vi.stubEnv("ELEVENLABS_API_KEY", "");

          await writeFile(
            path.join(state.home, ".profile"),
            "export ELEVENLABS_API_KEY=profile-key\n",
          );
          expectedKey = "profile-key";
          await expect(list()).resolves.toEqual([{ id: "saved-voice", name: "Saved voice" }]);
          vi.unstubAllEnvs();
          vi.restoreAllMocks();
        },
      );
    },
  );
});

it("never forwards a model-route credential to the ElevenLabs voice endpoint", async () => {
  const { withOpenClawTestState } = await import("openclaw/plugin-sdk/test-state");
  await withOpenClawTestState(
    {
      layout: "home",
      env: {
        ELEVENLABS_API_KEY: undefined,
        XI_API_KEY: undefined,
      },
    },
    async (state) => {
      await state.writeConfig({
        models: {
          providers: {
            elevenlabs: {
              apiKey: "model-route-key",
              baseUrl: "https://models.example.test",
              models: [],
            },
          },
        },
        tts: { providers: { elevenlabs: {} } },
      });
      vi.spyOn(os, "homedir").mockReturnValue(state.home);
      const seenKeys: string[] = [];
      await withServer(
        (request, response) => {
          const key = request.headers["xi-api-key"];
          if (typeof key === "string") {
            seenKeys.push(key);
          }
          response.writeHead(key === "model-route-key" ? 200 : 401, {
            "content-type": "application/json",
          });
          response.end(JSON.stringify({ voices: [], has_more: false }));
        },
        async (baseUrl) => {
          const provider = buildElevenLabsSpeechProvider({ formatErrorMessage });
          await expect(
            provider.listVoices?.({
              cfg: {
                models: {
                  providers: {
                    elevenlabs: {
                      apiKey: "model-route-key",
                      baseUrl: "https://models.example.test",
                      models: [],
                    },
                  },
                },
                tts: { providers: { elevenlabs: {} } },
              },
              baseUrl,
              timeoutMs: 5_000,
            }),
          ).rejects.toThrow("ElevenLabs API key missing");
          expect(seenKeys).toEqual([]);
        },
      );
      vi.restoreAllMocks();
    },
  );
});
