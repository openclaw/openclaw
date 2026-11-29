import { readProviderResponseErrorText } from "openclaw/plugin-sdk/provider-http";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";

export async function openOllamaChatResponse(params: {
  request: Parameters<typeof fetchWithSsrFGuard>[0];
  body: string;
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
      const detail = await readProviderResponseErrorText(
        response,
        8 * 1024,
        params.request.init?.headers ?? {},
        params.request.signal,
      ).catch(() => "unknown error");
      const error = response.status === 404 && shortcut ? safeParseJson<unknown>(detail) : null;
      const missing =
        isRecord(error) && typeof error.error === "string"
          ? /^model (['"])(.+)\1 not found(?:, try pulling it first)?$/u.exec(error.error)?.[2]
          : undefined;
      const payload = missing === params.exactModel ? safeParseJson<unknown>(body) : null;
      if (!shortcut || !isRecord(payload) || payload.model !== params.exactModel) {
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
