import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it } from "vitest";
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
