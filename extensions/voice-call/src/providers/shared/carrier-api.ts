import type { GetCallStatusResult } from "../../types.js";
import { guardedJsonApiRequest } from "./guarded-json-api.js";

type ApiRequest = Parameters<typeof guardedJsonApiRequest>[0];

export function createCarrierApi(
  name: "Twilio" | "Telnyx" | "Plivo",
  baseUrl: string,
  authorization: string,
  options: Pick<ApiRequest, "createError" | "malformedJsonMessage" | "cfg"> & {
    contentType?: string;
    statusContentType?: string;
  } = {},
) {
  const provider = name.toLowerCase();
  const headers = { Authorization: authorization };
  const allowedHostnames = [new URL(baseUrl).hostname];
  const request = <T = unknown>(
    endpoint: string,
    body: ApiRequest["body"],
    params?: Partial<Pick<ApiRequest, "method" | "allowNotFound" | "timeoutMs">>,
  ): Promise<T> =>
    guardedJsonApiRequest<T>({
      cfg: options.cfg,
      method: params?.method ?? "POST",
      allowNotFound: params?.allowNotFound,
      timeoutMs: params?.timeoutMs,
      body,
      url: `${baseUrl}${endpoint}`,
      headers: { ...headers, "Content-Type": options.contentType ?? "application/json" },
      allowedHostnames,
      auditContext: `voice-call.${provider}.api`,
      errorPrefix: `${name} API error`,
      createError: options.createError,
      malformedJsonMessage: options.malformedJsonMessage,
    });

  return {
    request,
    async getCallStatus<T>(
      endpoint: string,
      describe: (data: NonNullable<T>) => GetCallStatusResult,
    ): Promise<GetCallStatusResult> {
      try {
        const data = await guardedJsonApiRequest<T>({
          url: `${baseUrl}${endpoint}`,
          method: "GET",
          cfg: options.cfg,
          allowNotFound: true,
          headers: options.statusContentType
            ? { ...headers, "Content-Type": options.statusContentType }
            : headers,
          allowedHostnames,
          auditContext: `${provider}-get-call-status`,
          errorPrefix: `${name} get call status error`,
        });
        return data ? describe(data) : { status: "not-found", isTerminal: true };
      } catch {
        return { status: "error", isTerminal: false, isUnknown: true };
      }
    },
  };
}
