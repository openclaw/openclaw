/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { readGatewayDocumentAssets } from "./chat-html-preview-gateway-assets.ts";

afterEach(() => vi.unstubAllGlobals());

it("reads relative resources beside a Gateway document on this origin only", async () => {
  const documentUrl = "/__openclaw__/cap/token/__openclaw__/canvas/documents/cv/index.html";
  const bodies: Record<string, Response> = {
    [`${window.location.origin}/__openclaw__/cap/token/__openclaw__/canvas/documents/cv/style.css`]:
      new Response("body{color:red}", { headers: { "content-type": "text/css; charset=utf-8" } }),
    [`${window.location.origin}/__openclaw__/cap/token/__openclaw__/canvas/documents/cv/big.png`]:
      new Response(new Uint8Array(1024 * 1024 + 1)),
  };
  const fetch = vi.fn(
    async (url: URL) => bodies[url.href] ?? new Response("missing", { status: 404 }),
  );
  vi.stubGlobal("fetch", fetch);

  const result = await readGatewayDocumentAssets(documentUrl, [
    "style.css",
    "missing.svg",
    "big.png",
    "https://elsewhere.test/a.js",
  ]);

  expect(result.assets).toEqual([
    { ref: "style.css", mimeType: "text/css", content: btoa("body{color:red}") },
    { ref: "missing.svg", error: "not_found" },
    { ref: "big.png", error: "too_large" },
    { ref: "https://elsewhere.test/a.js", error: "unsupported" },
  ]);
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const [url, init] of fetch.mock.calls as unknown as [URL, RequestInit][]) {
    expect(url.origin).toBe(window.location.origin);
    expect(init).toMatchObject({ credentials: "same-origin" });
  }
});
