import {
  assertOkOrThrowHttpError,
  readProviderJsonObjectResponse,
  readProviderJsonResponse,
} from "../agents/provider-http-errors.js";
import { postJsonRequest } from "./shared.js";

type ProviderJsonPostParams = Parameters<typeof postJsonRequest>[0] & {
  errorLabel: string;
  onResponseHeaders?: (headers: Headers) => void;
  responseLabel?: string;
  errorOptions?: Parameters<typeof assertOkOrThrowHttpError>[2];
  readOptions?: Parameters<typeof readProviderJsonResponse>[2];
};

export function postJsonResponse(
  params: ProviderJsonPostParams & { objectResponse: true },
): Promise<Record<string, unknown>>;
export function postJsonResponse<T>(
  params: ProviderJsonPostParams & { objectResponse?: false },
): Promise<T>;
export async function postJsonResponse(
  params: ProviderJsonPostParams & { objectResponse?: boolean },
): Promise<unknown> {
  const {
    errorLabel,
    responseLabel,
    errorOptions,
    readOptions,
    objectResponse,
    onResponseHeaders,
    ...request
  } = params;
  const { response, release } = await postJsonRequest(request);
  try {
    await assertOkOrThrowHttpError(response, errorLabel, errorOptions);
    onResponseHeaders?.(response.headers);
    const read = objectResponse ? readProviderJsonObjectResponse : readProviderJsonResponse;
    return await read(response, responseLabel ?? errorLabel, readOptions);
  } finally {
    await release();
  }
}
