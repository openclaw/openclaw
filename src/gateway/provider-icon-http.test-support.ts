import { symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, type Mock, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readImageProbeFromHeader } from "../media/image-ops.js";
import { resolveProviderPresentation } from "./provider-presentation.js";
import { AUTH_TOKEN, sendRequest, withGatewayServer } from "./server-http.test-harness.js";

const AUTH = "Bearer test-token";
// Each test spies on a different global; leave the next test a clean global to spy on.
afterEach(() => {
  vi.restoreAllMocks();
});
export const PROVIDER_ICON_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGMwSJiAFTEMLQkACmxIAasRElQAAAAASUVORK5CYII=",
  "base64",
);
export function fixture(
  icon: NonNullable<ModelProviderConfig["icon"]>,
  provider = "workstation",
): OpenClawConfig {
  return {
    models: {
      providers: {
        [provider]: { baseUrl: "http://127.0.0.1:11434/v1", models: [], name: "Workstation", icon },
      },
    },
  };
}
export function artworkUrl(cfg: OpenClawConfig, provider = "workstation"): string {
  const icon = resolveProviderPresentation(cfg, provider).providerIcon;
  if (icon?.source !== "asset") {
    throw new Error("expected scoped icon asset");
  }
  return icon.url;
}
/**
 * Loads one remote icon fixture through the authenticated Gateway twice and returns the fetch
 * spy, settled: the cache is what answers the second request.
 */
export async function loadRemoteArtwork(options: {
  provider: string;
  body?: string;
}): Promise<Mock> {
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const bytes = options.body === undefined ? PROVIDER_ICON_PNG : options.body;
    return new Response(bytes, { headers: { "content-type": "image/png" } });
  });
  const cfg = fixture({ source: "url", url: "https://1.1.1.1/artwork.png" }, options.provider);
  const served = options.body === undefined ? 200 : 404;
  await withGatewayServer({
    prefix: `provider-remote-artwork-${options.provider}-`,
    resolvedAuth: AUTH_TOKEN,
    overrides: { controlUiEnabled: true, controlUiBasePath: "", getRuntimeConfig: () => cfg },
    run: async (server) => {
      const url = artworkUrl(cfg, options.provider);
      for (const attempt of ["first", "second"]) {
        const response = await sendRequest(server, { path: url, authorization: AUTH });
        expect(response.res.statusCode, attempt).toBe(served);
        if (served === 200) {
          expect(network, attempt).toHaveBeenCalledOnce();
        }
        // The remote icon cache settles asynchronously after the response; give it a turn.
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
      }
    },
  });
  return network;
}
describe("file provider artwork through authenticated Gateway HTTP", () => {
  const dirs = useAutoCleanupTempDirTracker(afterEach);
  it("serves only configured raster files, strips artwork to PNG, and observes presentation reloads", async () => {
    const dir = dirs.make("provider-icon-");
    const PNG = PROVIDER_ICON_PNG;
    writeFileSync(path.join(dir, "workstation.png"), PNG);
    let cfg = fixture({ source: "file", path: "workstation.png" });
    await withGatewayServer({
      prefix: "provider-artwork-",
      resolvedAuth: AUTH_TOKEN,
      overrides: {
        controlUiEnabled: true,
        controlUiBasePath: "/dashboard",
        getRuntimeConfig: () => cfg,
      },
      run: async (server) => {
        vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(dir, "openclaw.json"));
        const url = "/dashboard" + artworkUrl(cfg);
        cfg = fixture({ source: "file", path: "workstation.png" }, " Workstation ");
        expect(url).not.toContain("workstation.png");
        const unauthorized = await sendRequest(server, { path: url });
        expect(unauthorized.res.statusCode).toBe(401);
        const response = await sendRequest(server, { path: url, authorization: AUTH });
        expect(response.res.statusCode).toBe(200);
        expect(response.setHeader).toHaveBeenCalledWith("content-type", "image/png");
        const body = response.end.mock.calls[0]?.[0];
        if (!Buffer.isBuffer(body)) {
          throw new Error("expected sanitized PNG bytes");
        }
        expect(readImageProbeFromHeader(body)).toMatchObject({
          format: "png",
          width: 8,
          height: 8,
        });
        const etag = response.setHeader.mock.calls.find(([key]) => key === "etag")?.[1];
        const unchanged = await sendRequest(server, {
          path: url,
          authorization: AUTH,
          headers: { "if-none-match": String(etag) },
        });
        expect(unchanged.res.statusCode).toBe(304);
        const head = await sendRequest(server, { path: url, authorization: AUTH, method: "HEAD" });
        expect(head.res.statusCode).toBe(200);
        expect(head.getBody()).toBe("");
        const denied = await sendRequest(server, {
          path: url,
          authorization: AUTH,
          method: "POST",
        });
        expect(denied.res.statusCode).toBe(405);
        const unknown = await sendRequest(server, {
          path: url.replace("workstation?", "another?"),
          authorization: AUTH,
        });
        expect(unknown.res.statusCode).toBe(404);
        const unversioned = await sendRequest(server, {
          path: url.replace(/v=[^&]+/, "v=arbitrary"),
          authorization: AUTH,
        });
        expect(unversioned.res.statusCode).toBe(404);
        const ignoredPath = await sendRequest(server, {
          path: url + "&path=..%2F..%2Fetc%2Fpasswd",
          authorization: AUTH,
        });
        expect(ignoredPath.res.statusCode).toBe(200);
        expect(ignoredPath.end.mock.calls[0]?.[0]).toEqual(body);
        cfg = fixture({ source: "file", path: "missing.png" });
        const retired = await sendRequest(server, { path: url, authorization: AUTH });
        expect(retired.res.statusCode).toBe(404);
        const unavailable = await sendRequest(server, {
          path: "/dashboard" + artworkUrl(cfg),
          authorization: AUTH,
        });
        expect(unavailable.res.statusCode).toBe(404);
      },
    });
  });

  it("rejects active, malformed, oversized, and symlinked file payloads without serving source bytes", async () => {
    const dir = dirs.make("provider-invalid-icon-");
    const PNG = PROVIDER_ICON_PNG;
    writeFileSync(
      path.join(dir, "active.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    );
    writeFileSync(path.join(dir, "broken.png"), PNG.subarray(0, 20));
    writeFileSync(path.join(dir, "large.png"), Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]));
    writeFileSync(path.join(dir, "valid.png"), PNG);
    const outside = dirs.make("provider-icon-outside-namespace-");
    writeFileSync(path.join(outside, "valid.png"), PNG);
    symlinkSync(path.join(outside, "valid.png"), path.join(dir, "linked.png"));
    let cfg = fixture({ source: "file", path: "active.svg" });
    await withGatewayServer({
      prefix: "provider-invalid-artwork-",
      resolvedAuth: AUTH_TOKEN,
      overrides: { controlUiEnabled: true, controlUiBasePath: "", getRuntimeConfig: () => cfg },
      run: async (server) => {
        for (const name of ["active.svg", "broken.png", "large.png", "linked.png"]) {
          cfg = fixture({ source: "file", path: path.join(dir, name) });
          const response = await sendRequest(server, {
            path: artworkUrl(cfg),
            authorization: AUTH,
          });
          expect(response.res.statusCode, name).toBe(404);
          expect(response.getBody(), name).not.toContain("<svg");
        }
      },
    });
  });
});
