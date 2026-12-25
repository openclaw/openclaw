import { describe, expect, it } from "vitest";
import { resolveProxyRequestTarget } from "./connect-tunnel.js";

describe("proxy request target", () => {
  it.each(["https://speech.invalid:8443", "http://localhost:8080"])(
    "keeps double-slash paths on the CONNECT origin %s",
    (origin) => {
      const base = new URL(origin);
      const path = "//live/session?mode=audio";
      expect(resolveProxyRequestTarget(path, base).href).toBe(`${origin}${path}`);
      expect(resolveProxyRequestTarget(`${origin}/live`, base).href).toBe(`${origin}/live`);
      expect(() => resolveProxyRequestTarget("https://other.invalid/live", base)).toThrow(
        "Request target differs from CONNECT origin",
      );
    },
  );

  it("still requires an absolute URL outside CONNECT", () => {
    expect(resolveProxyRequestTarget("https://speech.invalid/live").host).toBe("speech.invalid");
    expect(() => resolveProxyRequestTarget("//live/session")).toThrow();
  });
});
