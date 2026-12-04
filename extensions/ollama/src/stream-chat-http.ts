import { isIP } from "node:net";
import { shouldUseEnvHttpProxyForUrl } from "openclaw/plugin-sdk/fetch-runtime";
import { redactProviderResponseErrorText } from "openclaw/plugin-sdk/provider-http";
import { readResponseTextPrefix } from "openclaw/plugin-sdk/response-limit-runtime";
import { fetchWithSsrFGuard, isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import { OLLAMA_LOCAL_REFUSAL_MESSAGE, OLLAMA_LOCAL_REFUSAL_TYPE } from "./stream-contract.js";

export async function openOllamaChatResponse(params: {
  request: Parameters<typeof fetchWithSsrFGuard>[0];
  body: string;
  localDaemon: boolean;
  exactModel: string;
  shortcutModel: string;
  onResponse: (response: Response) => Promise<void>;
}) {
  let body = params.body;
  let shortcut = params.shortcutModel !== params.exactModel ? params.shortcutModel : undefined;
  for (;;) {
    let receivedHeaders = false;
    const result = await fetchWithSsrFGuard({
      ...params.request,
      init: { ...params.request.init, body },
      onResponse: (status) => {
        receivedHeaders = true;
        params.request.onResponse?.(status);
      },
    }).catch((error: unknown) => {
      const cause = error instanceof TypeError ? error.cause : error;
      const sockets = cause instanceof AggregateError ? cause.errors : [cause];
      const endpoint = URL.parse(params.request.url);
      const hostname = endpoint?.hostname ?? "";
      const host = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
      if (
        params.localDaemon &&
        !receivedHeaders &&
        !params.request.signal?.aborted &&
        endpoint &&
        isLoopbackHost(host) &&
        // A proxy can share the origin's loopback address or port. Don't attribute its socket.
        !(
          process.env["OPENCLAW_PROXY_ACTIVE"] === "1" && shouldUseEnvHttpProxyForUrl(endpoint.href)
        ) &&
        sockets.length > 0 &&
        sockets.every(
          (socket: unknown) =>
            isRecord(socket) &&
            socket.code === "ECONNREFUSED" &&
            socket.syscall === "connect" &&
            socket.port === Number(endpoint.port || (endpoint.protocol === "https:" ? 443 : 80)) &&
            typeof socket.address === "string" &&
            (isIP(host) ? socket.address === host : isLoopbackHost(socket.address)),
        )
      ) {
        throw Object.assign(new Error(OLLAMA_LOCAL_REFUSAL_MESSAGE, { cause: error }), {
          code: "ECONNREFUSED",
          type: OLLAMA_LOCAL_REFUSAL_TYPE,
        });
      }
      throw error;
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
