import type { IncomingMessage, ServerResponse } from "node:http";
import { isNativeAppUiClient } from "../../packages/gateway-protocol/src/client-info.js";
import { getRuntimeConfig } from "../config/io.js";
import { getUserBackgroundImage } from "../state/user-background.js";
import { setControlUiImageCorsHeaders } from "./control-ui-image-cors.js";
import { parseControlUiUserBackgroundPath } from "./control-ui-user-background-route.js";
import { authorizeControlUiReadRequestOrReply } from "./http-auth-utils.js";
import { sendJson, sendMethodNotAllowed } from "./http-common.js";
import type { GatewayHttpRequestAuthOptions } from "./http-request-authority.js";
import type { GatewayWsClient } from "./server/ws-types.js";

export async function handleUserBackgroundHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: GatewayHttpRequestAuthOptions & {
    basePath?: string;
    clients?: ReadonlySet<GatewayWsClient>;
  },
): Promise<boolean> {
  const parsed = parseControlUiUserBackgroundPath(pathname, options.basePath);
  if (!parsed.matched) {
    return false;
  }
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const corsAllowed = setControlUiImageCorsHeaders(
    req,
    res,
    options.cfg ?? options.getRuntimeConfig?.() ?? getRuntimeConfig(),
  );
  if (req.method === "OPTIONS") {
    if (!corsAllowed) {
      sendJson(res, 403, { error: { type: "origin_not_allowed" } });
      return true;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization, X-OpenClaw-Gateway-Authorization",
    );
    res.setHeader("Access-Control-Max-Age", "600");
    res.writeHead(204);
    res.end();
    return true;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendMethodNotAllowed(res, "GET, HEAD");
    return true;
  }
  const auth = await authorizeControlUiReadRequestOrReply({
    req,
    res,
    ...options,
    requiredOperatorMethod: "users.background.get",
    allowTailscalePresentationRead: true,
    allowQueryToken: false,
    resolveDeviceLogin(identity) {
      for (const client of options.clients ?? []) {
        const grant = client.internal?.operatorDeviceTokenIdentity;
        if (
          grant?.deviceId === identity.deviceId &&
          grant.key === identity.key &&
          !client.invalidated &&
          isNativeAppUiClient(client.connect.client) &&
          client.authPolicy?.verifiedIdentity
        ) {
          return client.authPolicy.verifiedIdentity;
        }
      }
      return undefined;
    },
  });
  if (!auth) {
    return true;
  }
  setControlUiImageCorsHeaders(req, res, options.getRuntimeConfig?.() ?? getRuntimeConfig());
  const profileId = auth.authenticatedUserProfile?.profileId;
  if (!profileId || !parsed.assetId) {
    sendJson(res, 404, { error: { type: "not_found" } });
    return true;
  }
  for (;;) {
    const prepared = await getUserBackgroundImage(profileId, parsed.assetId, {
      includeBytes: req.method !== "HEAD",
    });
    if (!prepared.isCurrent()) {
      continue;
    }
    setControlUiImageCorsHeaders(req, res, options.getRuntimeConfig?.() ?? getRuntimeConfig());
    const image = prepared.image;
    if (prepared.byteLength === undefined) {
      sendJson(res, 404, { error: { type: "not_found" } });
      return true;
    }
    res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": prepared.byteLength });
    res.end(req.method === "HEAD" ? undefined : image);
    return true;
  }
}
