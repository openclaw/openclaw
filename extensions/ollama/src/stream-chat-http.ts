import { isIP } from "node:net";
import { shouldUseEnvHttpProxyForUrl } from "openclaw/plugin-sdk/fetch-runtime";
import { redactProviderResponseErrorText } from "openclaw/plugin-sdk/provider-http";
import { readResponseTextPrefix } from "openclaw/plugin-sdk/response-limit-runtime";
import { fetchWithSsrFGuard, isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import { OLLAMA_PROVIDER_ID } from "./discovery-shared.js";

function refusedConfiguredSocket(error: unknown, url: string): boolean {
  const endpoint = URL.parse(url);
  if (!endpoint || !isLoopbackHost(endpoint.hostname)) {
    return false;
  }
  // Even the same loopback address and port can belong to a configured proxy.
  if (process.env["OPENCLAW_PROXY_ACTIVE"] === "1" && shouldUseEnvHttpProxyForUrl(url)) {
    return false;
  }
  const host = endpoint.hostname.replace(/^\[|\]$/gu, "");
  const port = Number(endpoint.port || (endpoint.protocol === "https:" ? 443 : 80));
  const cause = error instanceof TypeError ? error.cause : error;
  const sockets = cause instanceof AggregateError ? cause.errors : [cause];
  return (
    sockets.length > 0 &&
    sockets.every(
      (socket: unknown) =>
        isRecord(socket) &&
        socket.code === "ECONNREFUSED" &&
        socket.syscall === "connect" &&
        socket.port === port &&
        typeof socket.address === "string" &&
        (isIP(host) ? socket.address === host : isLoopbackHost(socket.address)),
    )
  );
}

type ChatRequest = {
  request: Parameters<typeof fetchWithSsrFGuard>[0];
  body: string;
  exactModel: string;
  shortcutModel: string;
  onResponse: (response: Response) => Promise<void>;
};

export async function openOllamaChatResponse(
  params: ChatRequest & {
    model: { provider: string };
    localModel: boolean;
    localServiceLease?: { release(): void };
  },
) {
  let receivedHeaders = false;
  const { model, localModel, localServiceLease, request } = params;
  try {
    return await fetchChatResponse({
      ...params,
      request: {
        ...request,
        onResponse: () => {
          receivedHeaders = true;
        },
      },
    });
  } catch (error) {
    localServiceLease?.release();
    if (
      !receivedHeaders &&
      !request.signal?.aborted &&
      !localServiceLease &&
      localModel &&
      !("remote" in model && model.remote) &&
      model.provider === OLLAMA_PROVIDER_ID &&
      refusedConfiguredSocket(error, request.url)
    ) {
      throw Object.assign(new Error("connect ECONNREFUSED", { cause: error }), {
        type: "local_daemon_connection_refused",
        code: "ECONNREFUSED",
      });
    }
    throw error;
  }
}

async function fetchChatResponse(params: ChatRequest) {
  let body = params.body;
  let shortcut = params.shortcutModel !== params.exactModel ? params.shortcutModel : undefined;
  for (;;) {
    const result = await fetchWithSsrFGuard({
      ...params.request,
      init: { ...params.request.init, body },
    });
    try {
      const { response } = result;
      await params.onResponse(response);
      if (response.ok) {
        return result;
      }
      const { text, truncated } = await readResponseTextPrefix(response, 8 * 1024, {
        signal: params.request.signal,
        chunkTimeoutMs: 10_000,
      }).catch(() => ({ text: "unknown error", truncated: false }));
      const error =
        response.status === 404 && shortcut && !truncated ? safeParseJson<unknown>(text) : null;
      const missing =
        isRecord(error) && typeof error.error === "string"
          ? /^model (['"])(.+)\1 not found(?:, try pulling it first)?$/u.exec(error.error)?.[2]
          : undefined;
      const payload = missing === params.exactModel ? safeParseJson<unknown>(body) : null;
      if (!shortcut || !isRecord(payload) || payload.model !== params.exactModel) {
        const detail = redactProviderResponseErrorText(text, params.request.init?.headers ?? {}, {
          sourceTruncated: truncated,
        });
        throw Object.assign(new Error(`${response.status} ${detail}`), {
          status: response.status,
          body: detail,
        });
      }
      body = JSON.stringify({ ...payload, model: shortcut });
      shortcut = undefined;
    } catch (error) {
      await result.release();
      throw error;
    }
    await result.release();
  }
}
