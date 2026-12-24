import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createAsyncLock, sanitizeUntrustedFileName } from "@openclaw/fs-safe/advanced";
import { normalizeMimeType } from "@openclaw/media-core/mime";
import { buildOutboundMediaLoadOptions, type OutboundMediaAccess } from "../media/load-options.js";
import type { PluginStateKeyedStore } from "./plugin-state-runtime.js";
import { loadWebMedia } from "./web-media.js";

export {
  resolveOutboundMediaAccess,
  resolveOutboundMediaAccessForConfig,
} from "../media/load-options.js";
export { readMediaDurationMs } from "../media/media-duration.js";

export type OutboundMediaLoadOptions = {
  maxBytes?: number;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[] | "any";
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  workspaceDir?: string;
  proxyUrl?: string;
  fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  requestInit?: RequestInit;
  optimizeImages?: boolean;
  trustExplicitProxyDns?: boolean;
};

export async function loadOutboundMediaFromUrl(
  mediaUrl: string,
  options: OutboundMediaLoadOptions = {},
) {
  return await loadWebMedia(mediaUrl, buildOutboundMediaLoadOptions(options));
}

export function resolveHostedOutboundMediaRequest(
  req: IncomingMessage,
  res: ServerResponse,
  tokenParamPrefix: string,
): { url: URL; id: string; token: string; method: "GET" | "HEAD" } | boolean {
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    return false;
  }
  const prefix = `${tokenParamPrefix}_`;
  const [candidate, ...extra] = [...url.searchParams.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, token]) => ({ id: key.slice(prefix.length), token }))
    .filter(({ id }) => /^[a-f0-9]{24}$/.test(id));
  if (!candidate) {
    return false;
  }
  if (extra.length > 0) {
    res.statusCode = 400;
    res.end("Bad Request");
    return true;
  }
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET, HEAD");
    res.end("Method Not Allowed");
    return true;
  }
  return { url, ...candidate, method };
}

export type HostedOutboundMediaMetadata = {
  routePath: string;
  token: string;
  contentType?: string;
  fileName?: string;
  expiresAt: number;
  byteLength: number;
};

export type HostedOutboundMediaEntry = {
  metadata: HostedOutboundMediaMetadata;
  buffer: Buffer;
};

export type HostedOutboundMediaMetaRecord = HostedOutboundMediaMetadata & {
  id: string;
  chunkCount: number;
};

export type HostedOutboundMediaChunkRecord = {
  id: string;
  index: number;
  dataBase64: string;
};

export type HostedOutboundMediaOverflowPolicy = "evict-oldest" | "reject-new";

export type HostedOutboundMediaStore = {
  prepareUrl: (params: {
    mediaUrl: string;
    routePath: string;
    publicBaseUrl: string;
    maxBytes: number;
    mediaAccess?: OutboundMediaAccess;
    proxyUrl?: string;
    requestInit?: RequestInit;
    optimizeImages?: boolean;
    validateBeforePersist?: (media: {
      buffer: Buffer;
      contentType?: string;
      fileName?: string;
    }) => void | Promise<void>;
  }) => Promise<string>;
  readMetadata: (id: string, nowMs?: number) => Promise<HostedOutboundMediaMetadata | null>;
  read: (id: string, nowMs?: number) => Promise<HostedOutboundMediaEntry | null>;
  delete: (id: string) => Promise<void>;
  cleanupExpired: (nowMs?: number) => Promise<void>;
  clear: () => Promise<void>;
};

export type CreateHostedOutboundMediaStoreOptions = {
  metadataStore: PluginStateKeyedStore<HostedOutboundMediaMetaRecord>;
  chunkStore: PluginStateKeyedStore<HostedOutboundMediaChunkRecord>;
  ttlMs: number;
  resolveExpiresAtMs: (ttlMs: number) => number | undefined;
  createId?: () => string;
  createToken?: () => string;
  rawChunkBytes?: number;
  maxEntries?: number;
  maxChunkRows?: number;
  maxTotalBytes?: number;
  chunkRowsPerEntryBudget?: number;
  postExpiryRetentionMs?: number;
  overflowPolicy?: HostedOutboundMediaOverflowPolicy;
};

const DEFAULT_HOSTED_OUTBOUND_MEDIA_RAW_CHUNK_BYTES = 36 * 1024;
const DEFAULT_HOSTED_OUTBOUND_MEDIA_MAX_ENTRIES = 64;
const DEFAULT_HOSTED_OUTBOUND_MEDIA_CHUNK_ROWS_PER_ENTRY_BUDGET = 512;
const HOSTED_OUTBOUND_MEDIA_METADATA_TTL_GRACE_MS = 60_000;

function buildHostedOutboundMediaMetaKey(id: string): string {
  return `media:${id}:meta`;
}

function buildHostedOutboundMediaChunkKey(id: string, index: number): string {
  return `media:${id}:chunk:${String(index).padStart(4, "0")}`;
}

function parseHostedOutboundMediaMetaKey(key: string): string | undefined {
  const prefix = "media:";
  const suffix = ":meta";
  if (!key.startsWith(prefix) || !key.endsWith(suffix)) {
    return undefined;
  }
  const id = key.slice(prefix.length, -suffix.length);
  return id || undefined;
}

function isFutureHostedOutboundMediaExpiry(expiresAt: unknown, nowMs: number): expiresAt is number {
  return typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && expiresAt > nowMs;
}

function isRetainedHostedOutboundMediaExpiry(
  expiresAt: unknown,
  nowMs: number,
  postExpiryRetentionMs: number,
): expiresAt is number {
  return (
    typeof expiresAt === "number" &&
    Number.isSafeInteger(expiresAt) &&
    (expiresAt > nowMs || nowMs - expiresAt < postExpiryRetentionMs)
  );
}

function createHostedOutboundMediaMetadata(
  meta: HostedOutboundMediaMetaRecord,
): HostedOutboundMediaMetadata {
  return {
    routePath: meta.routePath,
    token: meta.token,
    ...(meta.contentType ? { contentType: meta.contentType } : {}),
    ...(meta.fileName ? { fileName: meta.fileName } : {}),
    expiresAt: meta.expiresAt,
    byteLength: meta.byteLength,
  };
}

async function deleteHostedOutboundMediaRows(
  id: string,
  metadataStore: PluginStateKeyedStore<HostedOutboundMediaMetaRecord>,
  chunkStore: PluginStateKeyedStore<HostedOutboundMediaChunkRecord>,
  knownChunkCount?: number,
): Promise<void> {
  const metaKey = buildHostedOutboundMediaMetaKey(id);
  const chunkCount = knownChunkCount ?? (await metadataStore.lookup(metaKey))?.chunkCount;
  if (chunkCount != null) {
    for (let index = 0; index < chunkCount; index += 1) {
      await chunkStore.delete(buildHostedOutboundMediaChunkKey(id, index));
    }
  }
  await metadataStore.delete(metaKey);
}

export function createHostedOutboundMediaStore(
  options: CreateHostedOutboundMediaStoreOptions,
): HostedOutboundMediaStore {
  const rawChunkBytes = options.rawChunkBytes ?? DEFAULT_HOSTED_OUTBOUND_MEDIA_RAW_CHUNK_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_HOSTED_OUTBOUND_MEDIA_MAX_ENTRIES;
  const chunkRowsPerEntryBudget =
    options.chunkRowsPerEntryBudget ?? DEFAULT_HOSTED_OUTBOUND_MEDIA_CHUNK_ROWS_PER_ENTRY_BUDGET;
  const maxChunkRows = options.maxChunkRows ?? maxEntries * chunkRowsPerEntryBudget;
  const overflowPolicy = options.overflowPolicy ?? "evict-oldest";
  const postExpiryRetentionMs = options.postExpiryRetentionMs ?? 0;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new Error("hosted outbound media maxEntries must be a positive integer");
  }
  if (!Number.isSafeInteger(maxChunkRows) || maxChunkRows < 1) {
    throw new Error("hosted outbound media maxChunkRows must be a positive integer");
  }
  if (!Number.isSafeInteger(postExpiryRetentionMs) || postExpiryRetentionMs < 0) {
    throw new Error("hosted outbound media postExpiryRetentionMs must be a non-negative integer");
  }
  if (
    options.maxTotalBytes !== undefined &&
    (!Number.isSafeInteger(options.maxTotalBytes) || options.maxTotalBytes < 1)
  ) {
    throw new Error("hosted outbound media maxTotalBytes must be a positive integer");
  }
  if (overflowPolicy !== "evict-oldest" && overflowPolicy !== "reject-new") {
    throw new Error("hosted outbound media overflowPolicy must be evict-oldest or reject-new");
  }
  const createId = options.createId ?? (() => randomBytes(12).toString("hex"));
  const createToken = options.createToken ?? (() => randomBytes(24).toString("hex"));
  const chunkPhysicalTtlMs = options.ttlMs + postExpiryRetentionMs;
  const metadataPhysicalTtlMs =
    options.ttlMs +
    Math.max(
      postExpiryRetentionMs,
      Math.min(options.ttlMs, HOSTED_OUTBOUND_MEDIA_METADATA_TTL_GRACE_MS),
    );
  if (
    !Number.isSafeInteger(chunkPhysicalTtlMs) ||
    chunkPhysicalTtlMs < 1 ||
    !Number.isSafeInteger(metadataPhysicalTtlMs) ||
    metadataPhysicalTtlMs < 1
  ) {
    throw new Error("hosted outbound media physical TTL must be a positive safe integer");
  }
  const withCapacityMutation = createAsyncLock();
  const activeReaders = new Map<string, number>();
  const deferredDeletes = new Set<string>();

  async function deleteEntry(id: string): Promise<boolean> {
    deferredDeletes.add(id);
    if ((activeReaders.get(id) ?? 0) > 0) {
      return false;
    }
    await deleteHostedOutboundMediaRows(id, options.metadataStore, options.chunkStore);
    deferredDeletes.delete(id);
    return true;
  }

  async function readMetadataRecord(
    id: string,
    nowMs: number,
  ): Promise<HostedOutboundMediaMetaRecord | null> {
    const meta = await options.metadataStore.lookup(buildHostedOutboundMediaMetaKey(id));
    if (!meta) {
      return null;
    }
    if (!isFutureHostedOutboundMediaExpiry(meta.expiresAt, nowMs)) {
      if (!isRetainedHostedOutboundMediaExpiry(meta.expiresAt, nowMs, postExpiryRetentionMs)) {
        await withCapacityMutation(async () => await deleteEntry(id));
      }
      return null;
    }
    return meta;
  }

  async function deleteStoredRow(
    row: Awaited<ReturnType<typeof options.metadataStore.entries>>[number],
  ): Promise<void> {
    const id = parseHostedOutboundMediaMetaKey(row.key);
    if (
      !id ||
      !Number.isSafeInteger(row.value.chunkCount) ||
      row.value.chunkCount < 1 ||
      row.value.chunkCount > maxChunkRows
    ) {
      await options.metadataStore.delete(row.key);
      return;
    }
    await deleteEntry(id);
  }

  async function cleanupExpired(nowMs = Date.now()): Promise<void> {
    await withCapacityMutation(async () => {
      for (const row of await options.metadataStore.entries()) {
        if (
          !isRetainedHostedOutboundMediaExpiry(row.value.expiresAt, nowMs, postExpiryRetentionMs)
        ) {
          await deleteStoredRow(row);
        }
      }
    });
  }

  async function acquireReader(
    id: string,
    nowMs: number,
  ): Promise<{
    meta: HostedOutboundMediaMetaRecord;
    close: () => Promise<void>;
  } | null> {
    activeReaders.set(id, (activeReaders.get(id) ?? 0) + 1);
    const close = async () => {
      const remaining = (activeReaders.get(id) ?? 1) - 1;
      if (remaining > 0) {
        activeReaders.set(id, remaining);
        return;
      }
      activeReaders.delete(id);
      if (deferredDeletes.has(id)) {
        await withCapacityMutation(async () => await deleteEntry(id));
      }
    };
    if (deferredDeletes.has(id)) {
      await close();
      return null;
    }
    const meta = await readMetadataRecord(id, nowMs).catch(async (error: unknown) => {
      await close();
      throw error;
    });
    if (!meta) {
      await close();
      return null;
    }
    return { meta, close };
  }

  async function pruneForCapacity(
    incomingChunkCount: number,
    incomingByteLength: number,
  ): Promise<void> {
    const nowMs = Date.now();
    if (options.maxTotalBytes !== undefined && incomingByteLength > options.maxTotalBytes) {
      throw new Error(
        `hosted outbound media payload exceeds aggregate byte capacity (${incomingByteLength}/${options.maxTotalBytes} bytes)`,
      );
    }
    const rows = await options.metadataStore.entries();
    const validRows = rows.filter((row) => {
      const id = parseHostedOutboundMediaMetaKey(row.key);
      return (
        id !== undefined &&
        row.value.id === id &&
        Number.isSafeInteger(row.value.chunkCount) &&
        row.value.chunkCount > 0 &&
        row.value.chunkCount <= maxChunkRows &&
        Number.isSafeInteger(row.value.byteLength) &&
        row.value.byteLength >= 0 &&
        isRetainedHostedOutboundMediaExpiry(row.value.expiresAt, nowMs, postExpiryRetentionMs)
      );
    });
    const validKeys = new Set(validRows.map((row) => row.key));
    const orderedRows = validRows.toSorted(
      (a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key),
    );
    const invalidRows = rows.filter((row) => !validKeys.has(row.key));
    for (const row of invalidRows) {
      await deleteStoredRow(row);
    }

    let entryCount = orderedRows.length;
    let chunkCount = orderedRows.reduce((total, row) => total + row.value.chunkCount, 0);
    let totalBytes = orderedRows.reduce((total, row) => total + row.value.byteLength, 0);
    const exceedsCapacity = () =>
      entryCount >= maxEntries ||
      chunkCount + incomingChunkCount > maxChunkRows ||
      (options.maxTotalBytes !== undefined &&
        totalBytes + incomingByteLength > options.maxTotalBytes);
    if (overflowPolicy === "reject-new" && exceedsCapacity()) {
      throw new Error(
        `hosted outbound media capacity is full (${entryCount}/${maxEntries} entries, ${
          chunkCount + incomingChunkCount
        }/${maxChunkRows} chunk rows, ${totalBytes + incomingByteLength}/${
          options.maxTotalBytes ?? "unbounded"
        } bytes)`,
      );
    }
    for (const row of orderedRows) {
      if (
        entryCount < maxEntries &&
        chunkCount + incomingChunkCount <= maxChunkRows &&
        (options.maxTotalBytes === undefined ||
          totalBytes + incomingByteLength <= options.maxTotalBytes)
      ) {
        break;
      }
      const id = row.value.id;
      if ((activeReaders.get(id) ?? 0) > 0) {
        continue;
      }
      if (await deleteEntry(id)) {
        entryCount -= 1;
        chunkCount -= row.value.chunkCount;
        totalBytes -= row.value.byteLength;
      }
    }
    if (exceedsCapacity()) {
      throw new Error("hosted outbound media capacity is full while active readers retain entries");
    }
  }

  return {
    async prepareUrl(params) {
      const expiresAt = options.resolveExpiresAtMs(options.ttlMs);
      if (expiresAt === undefined) {
        throw new Error("hosted outbound media expiry could not be resolved");
      }
      const media = await loadOutboundMediaFromUrl(params.mediaUrl, {
        maxBytes: params.maxBytes,
        mediaAccess: params.mediaAccess,
        ...(params.proxyUrl ? { proxyUrl: params.proxyUrl } : {}),
        ...(params.requestInit ? { requestInit: params.requestInit } : {}),
        ...(params.optimizeImages !== undefined ? { optimizeImages: params.optimizeImages } : {}),
      });
      await params.validateBeforePersist?.(media);
      const id = createId();
      const token = createToken();
      const chunkCount = Math.max(1, Math.ceil(media.buffer.byteLength / rawChunkBytes));
      if (chunkCount > maxChunkRows) {
        throw new Error(
          `hosted outbound media exceeds SQLite chunk row limit (${chunkCount}/${maxChunkRows})`,
        );
      }
      return await withCapacityMutation(async () => {
        await pruneForCapacity(chunkCount, media.buffer.byteLength);
        try {
          for (let index = 0; index < chunkCount; index += 1) {
            const chunk = media.buffer.subarray(index * rawChunkBytes, (index + 1) * rawChunkBytes);
            await options.chunkStore.register(
              buildHostedOutboundMediaChunkKey(id, index),
              {
                id,
                index,
                dataBase64: chunk.toString("base64"),
              },
              { ttlMs: chunkPhysicalTtlMs },
            );
          }
          await options.metadataStore.register(
            buildHostedOutboundMediaMetaKey(id),
            {
              id,
              routePath: params.routePath,
              token,
              ...(media.contentType ? { contentType: media.contentType } : {}),
              ...(media.fileName ? { fileName: media.fileName } : {}),
              expiresAt,
              chunkCount,
              byteLength: media.buffer.byteLength,
            },
            { ttlMs: metadataPhysicalTtlMs },
          );
        } catch (error) {
          await deleteHostedOutboundMediaRows(
            id,
            options.metadataStore,
            options.chunkStore,
            chunkCount,
          );
          throw error;
        }
        return `${params.publicBaseUrl}${params.routePath}${id}?token=${token}`;
      });
    },
    async readMetadata(id, nowMs = Date.now()) {
      const reader = await acquireReader(id, nowMs);
      if (!reader) {
        return null;
      }
      try {
        return deferredDeletes.has(id) ? null : createHostedOutboundMediaMetadata(reader.meta);
      } finally {
        await reader.close();
      }
    },
    async read(id, nowMs = Date.now()) {
      const reader = await acquireReader(id, nowMs);
      if (!reader) {
        return null;
      }
      const { close, meta } = reader;
      try {
        const expectedChunkCount = Math.max(1, Math.ceil(meta.byteLength / rawChunkBytes));
        if (
          !Number.isSafeInteger(meta.byteLength) ||
          meta.byteLength < 0 ||
          meta.chunkCount !== expectedChunkCount ||
          meta.chunkCount > maxChunkRows
        ) {
          await withCapacityMutation(async () => await deleteEntry(id));
          return null;
        }
        const buffer = Buffer.allocUnsafe(meta.byteLength);
        let offset = 0;
        let chunkBatch:
          | Awaited<ReturnType<NonNullable<typeof options.chunkStore.lookupMany>>>
          | undefined;
        const lookupBatchSize = 10_000;
        for (let index = 0; index < meta.chunkCount; index += 1) {
          if (options.chunkStore.lookupMany && index % lookupBatchSize === 0) {
            chunkBatch = await options.chunkStore.lookupMany(
              Array.from(
                { length: Math.min(lookupBatchSize, meta.chunkCount - index) },
                (_, chunkOffset) => buildHostedOutboundMediaChunkKey(id, index + chunkOffset),
              ),
            );
          }
          const result = chunkBatch?.[index % lookupBatchSize];
          if (result && !result.ok) {
            throw result.error;
          }
          const chunk = chunkBatch
            ? result?.value
            : await options.chunkStore.lookup(buildHostedOutboundMediaChunkKey(id, index));
          if (!chunk || chunk.id !== id || chunk.index !== index) {
            await withCapacityMutation(async () => await deleteEntry(id));
            return null;
          }
          const decoded = Buffer.from(chunk.dataBase64, "base64");
          const expectedBytes =
            index === meta.chunkCount - 1
              ? meta.byteLength - rawChunkBytes * (meta.chunkCount - 1)
              : rawChunkBytes;
          if (decoded.byteLength !== expectedBytes) {
            await withCapacityMutation(async () => await deleteEntry(id));
            return null;
          }
          decoded.copy(buffer, offset);
          offset += decoded.byteLength;
        }
        return {
          metadata: createHostedOutboundMediaMetadata(meta),
          buffer,
        };
      } finally {
        await close();
      }
    },
    async delete(id) {
      deferredDeletes.add(id);
      await withCapacityMutation(async () => await deleteEntry(id));
    },
    cleanupExpired,
    async clear() {
      await withCapacityMutation(
        async () => await Promise.all([options.metadataStore.clear(), options.chunkStore.clear()]),
      );
    },
  };
}

function encodeHostedOutboundMediaFileName(fileName: string): string {
  return encodeURIComponent(fileName).replace(
    /[\x27()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildHostedOutboundMediaResponseHeaders(
  metadata: Pick<HostedOutboundMediaMetadata, "byteLength" | "contentType" | "fileName">,
  options: { fallbackFileName?: string } = {},
): Record<string, string> {
  const contentType = normalizeMimeType(metadata.contentType) ?? "application/octet-stream";
  const fileName = sanitizeUntrustedFileName(
    metadata.fileName ?? options.fallbackFileName ?? "attachment.bin",
    "attachment.bin",
  );
  const asciiFallback = fileName.replace(/[^\x20-\x7e]|[%"\\]/g, "_").trim() || "attachment.bin";
  return {
    "Content-Type": contentType,
    "Content-Length": String(metadata.byteLength),
    "Content-Disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeHostedOutboundMediaFileName(fileName)}`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
}
