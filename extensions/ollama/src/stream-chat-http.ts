import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { redactProviderResponseErrorText } from "openclaw/plugin-sdk/provider-http";
import { readResponseTextPrefix } from "openclaw/plugin-sdk/response-limit-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

export async function openOllamaChatResponse(params: {
  config?: OpenClawConfig;
  request: Parameters<typeof fetchWithSsrFGuard>[0];
  body: string;
  errorHeaders?: HeadersInit;
  exactModel: string;
  shortcutModel: string;
  onResponse: (response: Response) => Promise<void>;
}) {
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
        chunkTimeoutMs: resolveTimeoutMs(
          "plugin.ollama.chat-error-body-idle",
          10_000,
          params.config,
        ),
      }).catch(() => ({ text: "unknown error", truncated: false }));
      const error =
        response.status === 404 && shortcut && !truncated ? safeParseJson<unknown>(text) : null;
      const missing =
        isRecord(error) && typeof error.error === "string"
          ? /^model (['"])(.+)\1 not found(?:, try pulling it first)?$/u.exec(error.error)?.[2]
          : undefined;
      const payload = missing === params.exactModel ? safeParseJson<unknown>(body) : null;
      if (!shortcut || !isRecord(payload) || payload.model !== params.exactModel) {
        const detail = redactProviderResponseErrorText(
          text,
          params.errorHeaders ?? params.request.init?.headers ?? {},
          { sourceTruncated: truncated },
        );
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
