import type { IncomingMessage, ServerResponse } from "node:http";
import type { BoardStore } from "../boards/board-store.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { buildBoardWidgetContentSecurityPolicy } from "./board-sandbox.js";
import { boardStore } from "./board-store.js";
import {
  BoardGatewayUnavailableError,
  BOARD_HTTP_PATH_PREFIX,
  verifyBoardViewTicket,
} from "./board-view-ticket.js";
import { withAuthorizedBoardWidgetView } from "./board-widget-view.js";
import { isReadHttpMethod, respondNotFound, respondPlainText } from "./control-ui-http-utils.js";
import { sendControlUiHtmlBody } from "./control-ui-static.js";
import { sendMethodNotAllowed } from "./http-common.js";
import {
  getRemoteControlUiIngressContext,
  assertRemoteControlUiIngressCurrent,
} from "./ingress-attribution.js";
import { prepareRemoteIngressSessionRead } from "./remote-ingress-session-read.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { sessionObserverScopeKey } from "./session-observer-model.js";

const BOARD_WIDGET_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// Widget HTML may be up to 10 MiB; cache only bodies up to 1 MiB.
const BOARD_WIDGET_HTML_COMPRESSION_CACHE_MAX_BYTES = 1024 * 1024;
const boardWidgetHtmlCompressionCache = new Map<string, Promise<Buffer>>();

type BoardHttpOptions = {
  resolveGatewayContext?: GatewayContextResolver;
  store?: BoardStore;
  nowMs?: number;
};

function parseBoardWidgetPath(pathname: string): { sessionKey: string; name: string } | undefined {
  const match = /^\/__openclaw__\/board\/([^/]+)\/([^/]+)\/index\.html$/.exec(pathname);
  if (!match) {
    return undefined;
  }
  try {
    const sessionKey = decodeURIComponent(match[1]!);
    const name = decodeURIComponent(match[2]!);
    if (!sessionKey || !BOARD_WIDGET_NAME_PATTERN.test(name)) {
      return undefined;
    }
    return { sessionKey, name };
  } catch {
    return undefined;
  }
}

export async function handleBoardHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: BoardHttpOptions = {},
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname;
  if (!pathname.startsWith(BOARD_HTTP_PATH_PREFIX)) {
    return false;
  }
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!isReadHttpMethod(req.method)) {
    sendMethodNotAllowed(res, "GET, HEAD");
    return true;
  }
  const path = parseBoardWidgetPath(pathname);
  if (!path) {
    respondNotFound(res);
    return true;
  }
  const ticket = url.searchParams.get("bt");
  if (!ticket) {
    respondPlainText(res, 401, "Unauthorized");
    return true;
  }
  try {
    const ingress = getRemoteControlUiIngressContext(req);
    const claims = verifyBoardViewTicket(ticket, { nowMs: opts.nowMs });
    if (!claims) {
      respondPlainText(res, 401, "Unauthorized");
      return true;
    }
    using ingressRead = await prepareRemoteIngressSessionRead(
      ingress?.resolvePrincipal(),
      claims.sessionKey,
      claims.agentId,
    );
    return await withAuthorizedBoardWidgetView(
      opts.store ?? boardStore,
      ticket,
      async (authorized) => {
        assertRemoteControlUiIngressCurrent(ingress);
        ingressRead.assertCurrent();
        const routeSessionKey = authorized.agentId
          ? sessionObserverScopeKey(authorized.sessionKey, authorized.agentId)
          : authorized.sessionKey;
        if (routeSessionKey !== path.sessionKey || authorized.name !== path.name) {
          respondPlainText(res, 401, "Unauthorized");
          return true;
        }
        const html = authorized.document.html;
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader(
          "Content-Security-Policy",
          buildBoardWidgetContentSecurityPolicy(authorized.document),
        );
        res.setHeader("Cache-Control", "no-cache");
        await sendControlUiHtmlBody(req, res, html, undefined, {
          conditional: true,
          head: req.method === "HEAD",
          ingressCheck: "cancellation-only",
          maxCachedBodyBytes: BOARD_WIDGET_HTML_COMPRESSION_CACHE_MAX_BYTES,
          compressionCache: boardWidgetHtmlCompressionCache,
          cacheCompressedBody: !isIncognitoSessionKey(authorized.sessionKey),
          etag: `W/"${Buffer.from(authorized.document.sha256, "hex").toString("base64url")}"`,
          notAcceptableMessage:
            "Not Acceptable. Supported encodings are gzip, Brotli (br), and identity.",
        });
        return true;
      },
      {
        gatewayContext: opts.resolveGatewayContext?.(),
        nowMs: opts.nowMs,
      },
    );
  } catch (error) {
    if (error instanceof BoardGatewayUnavailableError) {
      respondPlainText(res, 503, "Service Unavailable");
      return true;
    }
    respondPlainText(res, 401, "Unauthorized");
    return true;
  }
}
