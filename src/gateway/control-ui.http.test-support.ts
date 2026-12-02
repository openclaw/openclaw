import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import { expect, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { makeNetworkInterfacesSnapshot } from "../test-helpers/network-interfaces.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { handleControlUiAvatarRequest } from "./control-ui.js";
import { makeMockHttpResponse } from "./test-http-response.js";

export function setupTrustedProxyAuth(): ResolvedGatewayAuth {
  vi.spyOn(os, "networkInterfaces").mockReturnValue(
    makeNetworkInterfacesSnapshot({
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      eth0: [{ address: "10.0.0.2", family: "IPv4" }],
    }),
  );
  return {
    mode: "trusted-proxy",
    allowTailscale: false,
    trustedProxy: {
      userHeader: "x-forwarded-user",
    },
  };
}

export function createTrustedProxyHeaders(
  extraHeaders: IncomingMessage["headers"] = {},
): IncomingMessage["headers"] {
  return {
    host: "gateway.example.com",
    "x-forwarded-user": "nick@example.com",
    "x-forwarded-for": "203.0.113.10",
    "x-forwarded-proto": "https",
    ...extraHeaders,
  };
}

export const REAL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
export function createAvatarConfig(workspace: string, avatar: string): OpenClawConfig {
  return { agents: { entries: { main: { workspace, identity: { avatar } } } } };
}

export function expectStatus(result: { handled: boolean; res: ServerResponse }, code = 200) {
  expect(result).toMatchObject({ handled: true, res: { statusCode: code } });
}

export type HttpReply = Awaited<ReturnType<typeof runRequest>>;

export function expectNotFoundResponse(params: HttpReply) {
  expectStatus(params, 404);
  expect(params.end).toHaveBeenCalledWith("Not Found");
}

export type RequestParams = {
  url: string;
  method?: "GET" | "HEAD" | "POST";
  headers?: IncomingMessage["headers"];
  distinctHeaders?: IncomingMessage["headersDistinct"];
  remoteAddress?: string;
};
export type AuthParams = {
  auth?: ResolvedGatewayAuth;
  trustedProxies?: string[];
  basePath?: string;
};

function makeRequest(params: RequestParams): IncomingMessage {
  const headers = params.headers ?? {};
  return {
    url: params.url,
    method: params.method ?? "GET",
    headers,
    headersDistinct:
      params.distinctHeaders ??
      Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [
          name,
          Array.isArray(value) ? value : [String(value)],
        ]),
      ),
    socket: { remoteAddress: params.remoteAddress ?? "127.0.0.1" },
  } as IncomingMessage;
}

export async function runRequest<Options>(
  handler: (req: IncomingMessage, res: ServerResponse, options: Options) => Promise<boolean>,
  params: RequestParams,
  options: Options,
) {
  const response = makeMockHttpResponse();
  const handled = await handler(makeRequest(params), response.res, options);
  return {
    ...response,
    handled,
    headers: Object.fromEntries(
      response.setHeader.mock.calls.map(([name, value]): [string, unknown] => [
        String(name),
        value,
      ]),
    ),
    body: response.end.mock.calls[0]?.[0],
    text: String(response.end.mock.calls[0]?.[0] ?? ""),
  };
}

export function runAvatarRequest(params: RequestParams & AuthParams & { config: OpenClawConfig }) {
  setRuntimeConfigSnapshot(params.config);
  return runRequest(handleControlUiAvatarRequest, params, params);
}

export function trustedProxyRequest(headers?: IncomingMessage["headers"]) {
  return {
    auth: setupTrustedProxyAuth(),
    trustedProxies: ["10.0.0.1"],
    remoteAddress: "10.0.0.1",
    headers: createTrustedProxyHeaders(headers),
  };
}
