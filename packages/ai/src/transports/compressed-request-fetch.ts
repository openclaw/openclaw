import { getNodeZstd } from "../utils/node-zstd.js";
import {
  encodedModelRequestBodyStream,
  markEncodedModelRequestBody,
  readSerializedModelRequestProperty,
} from "./model-request-body.js";

const CLIPROXY_RESPONSE_HEADER = "x-cpa-trace-id";
const MIN_COMPRESSED_BODY_BYTES = 4096;
const compressionByEndpoint = new Map<string, boolean>();

function compressZstd(body: string | Uint8Array): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const zlib = getNodeZstd();
  return new Promise((resolve) => {
    if (!zlib) {
      resolve(undefined);
      return;
    }
    zlib.zstdCompress(body, (error, compressed) => {
      resolve(error ? undefined : Uint8Array.from(compressed));
    });
  });
}

function requestEndpoint(input: RequestInfo | URL): string | undefined {
  return input instanceof Request ? undefined : String(input);
}

function rejectsBody(response: Response): boolean {
  return response.status === 400 || response.status === 415;
}

async function compressRequest(init: RequestInit): Promise<RequestInit | undefined> {
  const { body } = init;
  if (typeof body !== "string" && !(body instanceof Uint8Array)) {
    return undefined;
  }
  const headers = new Headers(init.headers);
  if (body.length < MIN_COMPRESSED_BODY_BYTES || headers.has("content-encoding")) {
    return undefined;
  }
  const compressed = await compressZstd(body);
  if (!compressed) {
    return undefined;
  }
  const stream =
    encodedModelRequestBodyStream(body) ??
    readSerializedModelRequestProperty(
      typeof body === "string" ? body : new TextDecoder().decode(body),
      "stream",
    ) === true;
  markEncodedModelRequestBody(compressed, stream);
  headers.set("content-encoding", "zstd");
  headers.delete("content-length");
  return { ...init, headers, body: compressed };
}

export function withRequestCompression(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const endpoint = requestEndpoint(input);
    const compressed =
      init && endpoint && compressionByEndpoint.get(endpoint)
        ? await compressRequest(init)
        : undefined;
    if (compressed) {
      const response = await fetch(input, compressed);
      if (!rejectsBody(response)) {
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
    }
    const response = await fetch(input, init);
    if (endpoint) {
      if (compressed && !rejectsBody(response)) {
        compressionByEndpoint.set(endpoint, false);
      } else if (
        !compressionByEndpoint.has(endpoint) &&
        response.headers.has(CLIPROXY_RESPONSE_HEADER)
      ) {
        compressionByEndpoint.set(endpoint, true);
      }
    }
    return response;
  };
}
