import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export function chunkMatrixStateJson(
  value: string,
  maxBytes: number,
  maxChunks: number,
  limitMessage: string,
): string[] {
  if (value.length === 0) {
    return [];
  }
  const totalBytes = Buffer.byteLength(value, "utf8");
  if (totalBytes <= maxBytes) {
    if (maxChunks <= 0) {
      throw new Error(limitMessage);
    }
    return [value];
  }
  const chunks: string[] = [];
  if (totalBytes === value.length) {
    const needed = Math.ceil(value.length / maxBytes);
    if (needed > maxChunks) {
      throw new Error(limitMessage);
    }
    for (let offset = 0; offset < value.length; offset += maxBytes) {
      chunks.push(value.slice(offset, offset + maxBytes));
    }
    return chunks;
  }
  const len = value.length;
  let chunkStart = 0;
  let currentBytes = 0;
  for (let index = 0; index < len;) {
    const remaining = maxBytes - currentBytes;
    if (remaining > 0) {
      const runStart = index;
      const runLimit = index + remaining < len ? index + remaining : len;
      while (index < runLimit && value.charCodeAt(index) < 0x80) {
        index += 1;
      }
      currentBytes += index - runStart;
      if (index >= len) {
        break;
      }
      if (currentBytes >= maxBytes) {
        if (chunks.length >= maxChunks) {
          throw new Error(limitMessage);
        }
        chunks.push(value.slice(chunkStart, index));
        chunkStart = index;
        currentBytes = 0;
        continue;
      }
    }
    const unit = value.charCodeAt(index);
    let charBytes: number;
    let step = 1;
    if (unit < 0x80) {
      charBytes = 1;
    } else if (unit < 0x800) {
      charBytes = 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < len) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        charBytes = 4;
        step = 2;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (index > chunkStart && currentBytes + charBytes > maxBytes) {
      if (chunks.length >= maxChunks) {
        throw new Error(limitMessage);
      }
      chunks.push(value.slice(chunkStart, index));
      chunkStart = index;
      currentBytes = 0;
    }
    currentBytes += charBytes;
    index += step;
  }
  if (chunkStart < len) {
    if (chunks.length >= maxChunks) {
      throw new Error(limitMessage);
    }
    chunks.push(value.slice(chunkStart));
  }
  return chunks;
}

export async function readMatrixStateChunks<T>(
  store: Pick<PluginStateKeyedStore<T>, "lookup" | "lookupMany">,
  keys: string[],
  kind: string,
): Promise<string[] | null> {
  // Doctor supplies the published V1 store contract, where lookupMany is optional.
  const records = await store.lookupMany?.(keys);
  const chunks: string[] = [];
  for (let index = 0; index < keys.length; index += 1) {
    const result = records?.[index];
    if (result && !result.ok) {
      throw result.error;
    }
    const chunk = records ? result?.value : await store.lookup(keys[index]!);
    if (
      !isRecord(chunk) ||
      chunk.kind !== kind ||
      chunk.index !== index ||
      typeof chunk.data !== "string"
    ) {
      return null;
    }
    chunks.push(chunk.data);
  }
  return chunks;
}

export async function writeMatrixStateChunks<T>(
  store: Pick<PluginStateKeyedStore<T>, "register" | "entries" | "delete">,
  rows: {
    chunks: { key: string; value: T }[];
    meta: { key: string; value: T };
  },
  chunkKeyPrefix: string,
): Promise<void> {
  for (const row of rows.chunks) {
    await store.register(row.key, row.value);
  }
  await store.register(rows.meta.key, rows.meta.value);
  await pruneMatrixStateChunks(
    store,
    rows.chunks.map((row) => row.key),
    chunkKeyPrefix,
  );
}

export async function pruneMatrixStateChunks<T>(
  store: Pick<PluginStateKeyedStore<T>, "entries" | "delete">,
  retainedKeys: string[],
  chunkKeyPrefix: string,
): Promise<void> {
  const nextChunkKeys = new Set(retainedKeys);
  for (const row of await store.entries()) {
    if (row.key.startsWith(chunkKeyPrefix) && !nextChunkKeys.has(row.key)) {
      await store.delete(row.key);
    }
  }
}
