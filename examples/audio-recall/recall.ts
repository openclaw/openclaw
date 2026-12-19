import type {
  EmbeddingProviderAdapter,
  EmbeddingProviderCreateOptions,
} from "openclaw/plugin-sdk/embedding-providers";

type Moment = {
  sourceId: string;
  startMs: number;
  turnId?: string;
  transcript?: string;
};

// A reviewer supplies pre-authorized windows from ONE source. This example is
// not a shared memory store, a recorder, or a playback authorization mechanism.
export async function openSoundRecall(
  adapter: EmbeddingProviderAdapter,
  options: EmbeddingProviderCreateOptions,
  sourceId: string,
) {
  const model = adapter.normalizeModel?.(options) ?? options.model;
  if (!adapter.mediaModalities?.({ model }).includes("audio")) {
    throw new Error("The selected embedding model does not advertise audio support");
  }
  const { provider } = await adapter.create({ ...options, model });
  if (!provider) {
    throw new Error("The selected embedding provider is unavailable");
  }
  const windows: { moment: Moment; direction: number[] }[] = [];
  function unitVector(vector: number[]) {
    const length = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
    if (!(length > 0 && Number.isFinite(length))) {
      throw new Error("Expected a finite, nonzero embedding");
    }
    if (windows[0] && vector.length !== windows[0].direction.length) {
      throw new Error("Incompatible embedding dimensions");
    }
    return vector.map((x) => x / length);
  }
  return {
    async add(
      { startMs, turnId, transcript }: Omit<Moment, "sourceId">,
      bytes: Buffer,
      mimeType: string,
    ) {
      const vector = await provider.embed(
        { text: "", parts: [{ type: "inline-data", mimeType, data: bytes.toString("base64") }] },
        { inputType: "document" },
      );
      // Copy only the locator and optional display text. Neither the buffer nor
      // the request payload is kept once the embedding call completes.
      windows.push({
        moment: { sourceId, startMs, turnId, transcript },
        direction: unitVector(vector),
      });
    },
    async search(query: string) {
      if (!windows.length) {
        return [];
      }
      const queryVector = unitVector(await provider.embed(query, { inputType: "query" }));
      return windows
        .map(({ moment, direction }) => ({
          ...moment,
          score: direction.reduce((sum, x, i) => sum + x * queryVector[i]!, 0),
        }))
        .toSorted((a, b) => b.score - a.score);
    },
    async close() {
      windows.length = 0;
      await provider.close?.();
    },
  };
}
