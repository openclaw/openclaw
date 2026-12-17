import { createHash } from "node:crypto";
import type { AssistantMessage, Model } from "openclaw/plugin-sdk/llm";
import type { GoogleStreamChunk } from "openclaw/plugin-sdk/provider-transport-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { assertGoogleRequestSize } from "./transport-request-body.js";
import type { GoogleContinuationOptions } from "./transport-stream-types.js";

const REPLAY_TYPE = "google.generate_content.continuation";
const MAX_TOKEN_BYTES = 16 * 1024;

export function finalizeGoogleContinuationRequest(
  payload: unknown,
  params: Omit<Parameters<typeof prepareGoogleContinuation>[0], "requestBody" | "headers"> & {
    headers: Record<string, string> | undefined;
  },
) {
  if (!params.headers) {
    throw new Error("Google continuation request headers are unavailable");
  }
  if (!isRecord(payload) || "continuationToken" in payload || "continuation_token" in payload) {
    throw new Error("Google continuation requires token-free final generation input");
  }
  const requestBody = JSON.stringify(payload);
  if (requestBody === undefined) {
    throw new Error("Google continuation requires token-free final generation input");
  }
  const request: unknown = JSON.parse(requestBody);
  if (!isRecord(request) || "continuationToken" in request || "continuation_token" in request) {
    throw new Error("Google continuation requires token-free final generation input");
  }
  const continuation = prepareGoogleContinuation({
    ...params,
    headers: params.headers,
    requestBody,
  });
  if (continuation.token) {
    request.continuationToken = continuation.token;
  }
  const tokenBytes = continuation.token
    ? Buffer.byteLength(
        `${requestBody === "{}" ? "" : ","}"continuationToken":${JSON.stringify(continuation.token)}`,
        "utf8",
      )
    : 0;
  assertGoogleRequestSize(Buffer.byteLength(requestBody, "utf8") + tokenBytes);
  return { request, continuation };
}

function isToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value) <= MAX_TOKEN_BYTES &&
    value.trim() === value &&
    /^[A-Za-z0-9_+/-]+={0,2}$/u.test(value)
  );
}

export function prepareGoogleContinuation(params: {
  model: Model;
  url: string;
  headers: Record<string, string>;
  requestBody: string;
  options?: GoogleContinuationOptions;
}) {
  const { model, options } = params;
  const headers = Object.entries(params.headers)
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .filter(([name]) => name !== "x-request-id")
    .toSorted(([left], [right]) => left.localeCompare(right));
  const binding = createHash("sha256")
    .update(
      JSON.stringify([
        model.provider,
        model.api,
        model.id,
        params.url,
        options?.sessionId ?? null,
        options?.authProfileId ?? null,
        headers,
        params.requestBody,
      ]),
    )
    .digest("hex");
  const receipt = options?.googleContinuation;
  if (
    receipt !== undefined &&
    (receipt.v !== 1 ||
      receipt.type !== REPLAY_TYPE ||
      receipt.provider !== model.provider ||
      receipt.api !== model.api ||
      receipt.model !== model.id ||
      receipt.data !== binding ||
      !isToken(receipt.id))
  ) {
    throw new Error(
      "Google continuation does not match the original request and caller credential",
    );
  }
  return {
    token: receipt?.id,
    async *observe(chunks: AsyncIterable<GoogleStreamChunk>, output: AssistantMessage) {
      let token: string | undefined;
      let invalid = false;
      for await (const chunk of chunks) {
        if ((chunk.candidates?.length ?? 0) > 8) {
          invalid = true;
        }
        const candidate = chunk.candidates?.[0];
        if (candidate?.continuationToken !== undefined) {
          if (!isToken(candidate.continuationToken)) {
            invalid = true;
          } else if (candidate.finishReason != null) {
            if (
              candidate.finishReason !== "CONTINUATION" ||
              (token !== undefined && token !== candidate.continuationToken)
            ) {
              invalid = true;
            } else {
              token = candidate.continuationToken;
            }
          }
        }
        if (
          candidate?.finishReason &&
          candidate.finishReason !== "CONTINUATION" &&
          candidate.finishReason !== "FINISH_REASON_UNSPECIFIED"
        ) {
          invalid = true;
        }
        yield chunk;
      }
      if (token && !invalid && output.stopReason === "length") {
        output.providerReplay = {
          v: 1,
          type: REPLAY_TYPE,
          id: token,
          data: binding,
          provider: model.provider,
          api: model.api,
          model: model.id,
        };
      }
    },
  };
}
