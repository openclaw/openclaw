import type { IncomingMessage, ServerResponse } from "node:http";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sendJsonNoStore } from "../infra/http-json.js";
import { readPluginToolRefusedBeforeEntry } from "../plugins/plugin-instance-error.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";
import {
  readJsonBodyOrError,
  sendJson,
  sendMethodNotAllowed,
  watchClientDisconnect,
} from "./http-common.js";
import type { GatewayHttpRequestAuthOptions } from "./http-request-authority.js";
import { authorizeScopedGatewayHttpRequestOrReply, getHeader } from "./http-utils.js";
import { prepareGatewayHttpOperatorRunAuthority } from "./operator-run-authority.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import type { ToolsInvokeInput } from "./tools-invoke-shared.js";

const DEFAULT_BODY_BYTES = 2 * 1024 * 1024;

function sendRetryLater(res: ServerResponse, message: string) {
  res.setHeader("Retry-After", "1");
  sendJsonNoStore(res, 503, { ok: false, error: { type: "unavailable", message } });
}

export async function handleToolsInvokeHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: GatewayHttpRequestAuthOptions & {
    maxBodyBytes?: number;
    isStartupPluginRuntimeReady?: () => boolean;
    resolveGatewayContext?: GatewayContextResolver;
  },
): Promise<boolean> {
  const url = URL.parse(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (!url) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "bad_request", message: "Invalid request URL" }));
    return true;
  }
  if (url.pathname !== "/tools/invoke") {
    return false;
  }

  if (req.method !== "POST") {
    sendMethodNotAllowed(res, "POST");
    return true;
  }

  const authResult = await authorizeScopedGatewayHttpRequestOrReply({
    ...opts,
    req,
    res,
    operatorMethod: "agent",
  });
  if (!authResult) {
    return true;
  }
  const { cfg, requestAuth, operatorScopes } = authResult;
  if (req.socket.destroyed || res.destroyed || res.socket?.destroyed) {
    return true;
  }
  if (opts.isStartupPluginRuntimeReady?.() === false) {
    sendRetryLater(res, "Tool policies are starting. Please retry.");
    return true;
  }
  const abortController = new AbortController();
  const operatorAccessAuthority = requestAuth.operatorAccessAuthority;
  const signal = abortController.signal;
  const stopWatchingDisconnect = watchClientDisconnect(req, res, abortController);
  let releaseAdmission: (() => void) | undefined;

  try {
    const bodyUnknown = await readJsonBodyOrError(
      req,
      res,
      opts.maxBodyBytes ?? DEFAULT_BODY_BYTES,
    );
    if (bodyUnknown === undefined) {
      return true;
    }
    const { invokeGatewayTool } = await import("./tools-invoke-shared.js");
    if (signal.aborted) {
      return true;
    }
    const body = (bodyUnknown ?? {}) as ToolsInvokeInput;
    if (body.args !== undefined && !isRecord(body.args)) {
      sendJson(res, 400, {
        ok: false,
        error: { type: "invalid_request", message: "tools.invoke args must be an object" },
      });
      return true;
    }

    const messageChannel = normalizeMessageChannel(
      getHeader(req, "x-openclaw-message-channel") ?? "",
    );
    const accountId = normalizeOptionalString(getHeader(req, "x-openclaw-account-id"));
    const agentTo = normalizeOptionalString(getHeader(req, "x-openclaw-message-to"));
    const agentThreadId = normalizeOptionalString(getHeader(req, "x-openclaw-thread-id"));
    const context = opts.resolveGatewayContext?.();
    if ((requestAuth.authenticatedUserProfile || requestAuth.openclawIdPrincipal) && !context) {
      sendJson(res, 503, {
        error: { message: "Gateway context is unavailable; retry shortly.", type: "unavailable" },
      });
      return true;
    }
    const principal = {
      authenticatedUserProfile: requestAuth.authenticatedUserProfile,
      operatorRoleActor: requestAuth.operatorRoleActor,
      openclawIdPrincipal: requestAuth.openclawIdPrincipal,
      operatorAccessAuthority,
    };
    const admitted = context
      ? await prepareGatewayHttpOperatorRunAuthority({
          client: createSyntheticPluginRuntimeClient({ ...principal, scopes: operatorScopes }),
          context: { ...context, resolveGatewayContext: opts.resolveGatewayContext },
          sourceAuthority: operatorAccessAuthority,
          hasCurrentClientAuthority: requestAuth.hasCurrentClientAuthority,
        })
      : undefined;
    releaseAdmission = admitted?.release;
    const authority = admitted?.authority;
    const client = createSyntheticPluginRuntimeClient({
      ...principal,
      operatorRunAuthority: authority,
      scopes: authority ? [...authority.scopes] : operatorScopes,
    });
    const outcome = await withPluginRuntimeGatewayRequestScope(
      {
        client,
        context,
        resolveGatewayContext: opts.resolveGatewayContext,
        signal,
        hasCurrentClientAuthority: () => !signal.aborted,
        isWebchatConnect: () => false,
        pluginRegistry: context?.getGatewayMethodRegistry?.().pluginRegistry,
      },
      () =>
        invokeGatewayTool({
          cfg,
          input: body,
          messageChannel: messageChannel ?? undefined,
          accountId,
          agentTo,
          agentThreadId,
          authenticatedUserProfile: requestAuth.authenticatedUserProfile,
          operatorRoleActor: requestAuth.operatorRoleActor,
          openclawIdPrincipal: requestAuth.openclawIdPrincipal,
          operatorScopes: client.connect.scopes,
          senderIsOwner: authority?.grant.owner,
          conversationReadOrigin: "direct-operator",
          toolCallIdPrefix: "http",
          signal,
        }),
    );
    if (signal.aborted) {
      return true;
    }
    if (outcome.ok) {
      sendJson(res, outcome.status, { ok: true, result: outcome.result });
    } else {
      sendJson(res, outcome.status, { ok: false, error: outcome.error });
    }
  } catch (error) {
    if (res.writableEnded || res.destroyed) {
      return true;
    }
    if (readPluginToolRefusedBeforeEntry(error) !== undefined && !res.headersSent) {
      sendRetryLater(res, "A plugin was reloaded during this request. Please retry.");
      return true;
    }
    throw error;
  } finally {
    stopWatchingDisconnect();
    releaseAdmission?.();
    abortController.abort(new Error("HTTP tool invocation authority ended"));
  }

  return true;
}
