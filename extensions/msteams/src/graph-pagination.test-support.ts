import type { MSTeamsGraphToken } from "./graph.js";

export function createGraphPageGuard(
  loadPage: (params: { token: MSTeamsGraphToken; path: string }) => Promise<unknown>,
) {
  return async (params: { url: string; init?: RequestInit }) => {
    const authorization = new Headers(params.init?.headers).get("authorization") ?? "";
    const origin = new URL(params.url).origin;
    const payload = await loadPage({
      token: { accessToken: authorization.replace(/^Bearer /, ""), origin },
      path: params.url.replace(`${origin}/v1.0`, ""),
    });
    return {
      response: new Response(JSON.stringify(payload), {
        headers: { "content-type": "application/json" },
      }),
      finalUrl: params.url,
      release: async () => undefined,
    };
  };
}
