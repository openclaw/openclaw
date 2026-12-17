export function parseEmbedding(raw: string): number[] {
  try {
    // SAFETY: This public legacy JSON helper preserves its array-only decoding contract.
    const parsed = JSON.parse(raw) as number[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function encodeMemoryEmbedding(embedding: readonly number[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(embedding.length * 8);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < embedding.length; index += 1) {
    const coordinate = embedding[index];
    if (typeof coordinate !== "number" || !Number.isFinite(coordinate)) {
      throw new Error("Memory embeddings require finite numeric coordinates");
    }
    view.setFloat64(index * 8, coordinate, true);
  }
  return bytes;
}

export function decodeMemoryEmbedding(bytes: Uint8Array): number[] {
  if (bytes.byteLength % 8 !== 0) {
    return [];
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const embedding: number[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += 8) {
    const coordinate = view.getFloat64(offset, true);
    if (!Number.isFinite(coordinate)) {
      return [];
    }
    embedding.push(coordinate);
  }
  return embedding;
}
