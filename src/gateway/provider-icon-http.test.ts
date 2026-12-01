import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  artworkUrl,
  fixture,
  loadRemoteArtwork,
  PROVIDER_ICON_PNG as PNG,
} from "./provider-icon-http.test-support.js";
import { AUTH_TOKEN, sendRequest, withGatewayServer } from "./server-http.test-harness.js";

const AUTH = "Bearer test-token";

describe("provider artwork through authenticated Gateway HTTP", () => {
  it("fetches public HTTPS artwork instead of blocking it", async () => {
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () => new Response(PNG, { headers: { "content-type": "image/png" } }),
      );
    const cfg = fixture({ source: "url", url: "https://1.1.1.1/artwork.png" });
    await withGatewayServer({
      prefix: "provider-remote-artwork-",
      resolvedAuth: AUTH_TOKEN,
      overrides: { controlUiEnabled: true, controlUiBasePath: "", getRuntimeConfig: () => cfg },
      run: async (server) => {
        const response = await sendRequest(server, { path: artworkUrl(cfg), authorization: AUTH });
        expect(response.res.statusCode).toBe(200);
        expect(network).toHaveBeenCalledOnce();
      },
    });
  });

  it("stamps remote icon cache expiry on the process monotonic clock", () => {
    // Pure process-local TTL bookkeeping (never persisted, never exchanged): a wall-clock
    // step must not expire in-memory icons.
    const source = readFileSync(new URL("./provider-icon-http.ts", import.meta.url), "utf8");
    const stamps = source.split(/\r?\n/).filter((line) => /expiresAt(?: = |: )/.test(line));
    expect(stamps).toHaveLength(3);
    expect(stamps.filter((line) => /Date\.now\(\)/.test(line))).toEqual([]);
    expect(stamps.filter((line) => /monotonicNow\(\)/.test(line))).toHaveLength(2);
    expect(stamps.some((line) => /\+ FAILURE_RETAIN_MS;/.test(line))).toBe(true);
  });

  it("keeps the remote icon cache valid across a wall-clock step", async () => {
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () => new Response(PNG, { headers: { "content-type": "image/png" } }),
      );
    // Only the wall clock is stepped. The monotonic clock (what the cache reads) keeps
    // flowing in real time, so a barely-aged entry must stay valid across the step.
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const cfg = fixture({ source: "url", url: "https://1.1.1.1/wall-clock-step.png" });
      await withGatewayServer({
        prefix: "provider-remote-artwork-clock-",
        resolvedAuth: AUTH_TOKEN,
        overrides: { controlUiEnabled: true, controlUiBasePath: "", getRuntimeConfig: () => cfg },
        run: async (server) => {
          const url = artworkUrl(cfg);
          const first = await sendRequest(server, { path: url, authorization: AUTH });
          expect(first.res.statusCode).toBe(200);
          expect(network).toHaveBeenCalledOnce();
          // Step the wall clock far past the cache TTL while the process has barely run:
          // the cached icon must answer, not a re-fetch.
          wallClock.mockReturnValue(1_000 + 20 * 60 * 1000);
          const cached = await sendRequest(server, { path: url, authorization: AUTH });
          expect(cached.res.statusCode).toBe(200);
          expect(network).toHaveBeenCalledOnce();
        },
      });
    } finally {
      wallClock.mockRestore();
    }
  });

  it("serves a remote icon from the cache without reading the network again", async () => {
    const network = await loadRemoteArtwork({ provider: "cached-workstation" });
    expect(network).toHaveBeenCalledOnce();
  });

  it("retains a failed remote icon load instead of re-reading the network on every request", async () => {
    const network = await loadRemoteArtwork({
      provider: "failed-workstation",
      body: "<html>not an image</html>",
    });
    expect(network).toHaveBeenCalledOnce();
  });

  it("blocks private remote targets before network I/O", async () => {
    const network = vi.spyOn(globalThis, "fetch");
    const cfg = fixture({ source: "url", url: "https://127.0.0.1/private.png" });
    await withGatewayServer({
      prefix: "provider-remote-artwork-private-",
      resolvedAuth: AUTH_TOKEN,
      overrides: { controlUiEnabled: true, controlUiBasePath: "", getRuntimeConfig: () => cfg },
      run: async (server) => {
        const response = await sendRequest(server, { path: artworkUrl(cfg), authorization: AUTH });
        expect(response.res.statusCode).toBe(404);
        expect(network).not.toHaveBeenCalled();
      },
    });
  });
});
