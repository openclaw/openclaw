import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export const EMBEDDING_REFUSAL_META_KEY = "memory_embedding_refusal_v1";

export type MemoryEmbeddingEndpoint = {
  provider: string;
  baseUrl: string;
  model: string;
  headers?: unknown;
};

export type MemoryEmbeddingRefusal = MemoryEmbeddingEndpoint & {
  status: number;
  recordedAt: string;
};

const PERSISTENT_REFUSAL_STATUSES = new Set([404, 405, 501]);
const TRANSIENT_REFUSAL_STATUSES = new Set([401, 403, 429]);

export function readMemoryEmbeddingEndpoint(value: unknown): MemoryEmbeddingEndpoint | undefined {
  const record = asNullableRecord(value);
  const provider = record?.provider;
  const baseUrl = record?.baseUrl;
  const model = record?.model;
  const headers = record?.headers;
  return typeof provider === "string" && typeof baseUrl === "string" && typeof model === "string"
    ? { provider, baseUrl, model, ...(headers === undefined ? {} : { headers }) }
    : undefined;
}

export function parseMemoryEmbeddingRefusal(value: unknown): MemoryEmbeddingRefusal | null {
  if (typeof value !== "string" || !value) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  const endpoint = readMemoryEmbeddingEndpoint(parsed);
  const record = asNullableRecord(parsed);
  const status = record?.status;
  const recordedAt = record?.recordedAt;
  return endpoint && typeof status === "number" && typeof recordedAt === "string"
    ? { ...endpoint, status, recordedAt }
    : null;
}

function headerIdentity(endpoint: MemoryEmbeddingEndpoint): string {
  const { headers } = endpoint;
  const entries = Array.isArray(headers)
    ? headers
    : Object.entries(asNullableRecord(headers) ?? {});
  return JSON.stringify(entries.map((entry) => JSON.stringify(entry)).toSorted());
}

export function isSameMemoryEmbeddingEndpoint(
  left: MemoryEmbeddingEndpoint,
  right: MemoryEmbeddingEndpoint,
): boolean {
  return (
    left.provider === right.provider &&
    left.baseUrl === right.baseUrl &&
    left.model === right.model &&
    headerIdentity(left) === headerIdentity(right)
  );
}

function readEmbeddingHttpStatus(err: unknown): number | undefined {
  let current = err;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    if ("status" in current && typeof current.status === "number") {
      return current.status;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

export function classifyEmbeddingEndpointFailure(
  err: unknown,
): { kind: "persistent" | "transient"; status: number } | undefined {
  const status = readEmbeddingHttpStatus(err);
  if (status === undefined) {
    return undefined;
  }
  if (PERSISTENT_REFUSAL_STATUSES.has(status)) {
    return { kind: "persistent", status };
  }
  if (TRANSIENT_REFUSAL_STATUSES.has(status) || (status >= 500 && status <= 599)) {
    return { kind: "transient", status };
  }
  return undefined;
}

export function formatMemoryEmbeddingRefusal(refusal: MemoryEmbeddingRefusal): string {
  const host = URL.parse(refusal.baseUrl)?.host ?? refusal.baseUrl;
  return (
    `keyword-only: ${host} refused embeddings for ${refusal.model} (${refusal.status}); ` +
    "set memory.search.provider or memory.search.remote to use embeddings"
  );
}
