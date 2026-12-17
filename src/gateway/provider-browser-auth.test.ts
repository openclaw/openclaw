import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import {
  createProviderBrowserAuthSession,
  handleProviderOAuthCallback,
} from "./provider-browser-auth.js";

function visit(path: string, cookie?: string) {
  const req = new IncomingMessage(new Socket());
  req.method = "GET";
  req.url = path;
  req.headers.cookie = cookie;
  const res = new ServerResponse(req);
  expect(handleProviderOAuthCallback(req, res)).toBe(true);
  return res;
}

it.each([true, false])(
  "exposes a pending provider URL only for a current, browser-bound relay (relay=%s)",
  async (relay) => {
    const opened = Promise.withResolvers<void>();
    const session = createProviderBrowserAuthSession({
      browserOrigin: { origin: "https://gateway.example", requestHost: "gateway.example" },
      browserBinding: { cookieName: "browser", cookieValue: "initiator" },
      openUrl: async () => opened.resolve(),
    });
    const authorizationUrl = "https://provider.example/authorize?state=relay-state";
    const result = session.authorizePrepared({
      timeoutMs: 60_000,
      prepare: () => ({
        state: "relay-state",
        authorizationUrl,
        ...(relay ? { callbackRelayUrl: "https://client.example/oauth/relay/callback" } : {}),
      }),
    });
    const path = "/oauth/provider/continue?state=relay-state";
    try {
      await opened.promise;
      const cookie = "browser=initiator";
      if (relay) {
        for (const wrongCookie of [undefined, "browser=other", cookie + "; " + cookie]) {
          const response = visit(path, wrongCookie);
          expect(response.statusCode).toBe(403);
          expect(response.hasHeader("Location")).toBe(false);
        }
        const response = visit(path, cookie);
        expect(response.statusCode).toBe(302);
        expect(response.getHeader("Location")).toBe(authorizationUrl);
        expect(response.hasHeader("Set-Cookie")).toBe(false);
        using clock = vi.spyOn(Date, "now");
        clock.mockReturnValue(Date.now() + 60_001);
        expect(visit(path, cookie).statusCode).toBe(410);
        await expect(result).rejects.toMatchObject({ reason: "timed_out" });
      } else {
        expect(visit(path, cookie).statusCode).toBe(410);
        expect(visit("/oauth/provider/callback?state=relay-state&code=ok", cookie).statusCode).toBe(
          200,
        );
        await expect(result).resolves.toMatchObject({ code: "ok" });
      }
    } finally {
      session.close();
      await result.catch(() => {});
    }
  },
);
