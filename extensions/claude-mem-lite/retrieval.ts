export type Strategy = "hybrid" | "compact" | "timeline" | "adaptive";
export type Vector = number[];
const tokens = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
function cosine(a: Vector, b: Vector) {
  let dot = 0,
    aa = 0,
    bb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!,
      y = b[i]!;
    dot += x * y;
    aa += x * x;
    bb += y * y;
  }
  return dot / Math.sqrt(aa * bb || 1);
}

// The optional lab endpoint receives only eligible, scoped text. No embedding
// cache survives a turn. Inference failures fall back to lexical retrieval.
export async function embed(texts: string[], signal: AbortSignal) {
  const vectors: Vector[] = [];
  for (let i = 0; i < texts.length; i += 16) {
    const input = texts.slice(i, i + 16);
    const response = await fetch("http://127.0.0.1:18467/v1/embeddings", {
      method: "POST",
      redirect: "error",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input, model: "bge" }),
    });
    if (!response.ok) {
      throw new Error("Local embeddings unavailable");
    }
    const data = ((await response.json()) as { data: { embedding: Vector; index: number }[] }).data;
    if (data.length !== input.length) {
      throw new Error("Incomplete embedding batch");
    }
    for (const [j, v] of data.entries()) {
      if (
        v.index !== j ||
        !Array.isArray(v.embedding) ||
        v.embedding.length !== 384 ||
        !v.embedding.every(Number.isFinite)
      ) {
        throw new Error("Invalid vector");
      }
      vectors.push(v.embedding);
    }
  }
  return vectors;
}
export function rank(notes: string[], query: string, vectors: Vector[], strategy: Strategy) {
  const words = notes.map(tokens),
    q = new Set(tokens(query)),
    df = new Map<string, number>();
  for (const list of words) {
    for (const term of new Set(list)) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }
  const idf = (term: string) => Math.log((1 + notes.length) / (1 + (df.get(term) ?? 0)));
  const terms = [...q].filter((x) => df.has(x) && idf(x) > 0.45);
  const sum = terms.reduce((a, x) => a + idf(x), 0) || 1;
  const queryVector = vectors[notes.length];
  const ranked = words
    .map((list, i) => {
      const overlap = terms.filter((x) => list.includes(x)).reduce((a, x) => a + idf(x), 0) / sum;
      const similarity = queryVector ? cosine(vectors[i]!, queryVector) : 0;
      return { i, overlap, score: 0.58 * overlap + 0.42 * similarity };
    })
    .toSorted((a, b) => b.score - a.score || b.i - a.i);
  const top = ranked[0];
  if (!top) {
    return { ids: [], resolve: false };
  }
  if (strategy === "hybrid" || strategy === "compact") {
    return {
      ids: ranked
        .slice(0, strategy === "compact" ? 2 : 3)
        .map((x) => x.i)
        .toSorted((a, b) => a - b),
      resolve: false,
    };
  }
  // Treat repeated literal prefixes as candidate version families. No
  // interpretation of the requested time or value occurs in the index.
  const prefix = (a: number, b: number) => {
    const left = words[a]!,
      right = words[b]!;
    let shared = 0,
      rare = 0;
    for (const [i, w] of left.entries()) {
      if (w !== right[i]) {
        break;
      }
      shared++;
      if (idf(w) > 1) {
        rare++;
      }
    }
    return shared >= 3 && (rare >= 2 || notes.length <= 6);
  };
  const family = ranked
    .filter((x) => x.i === top.i || prefix(x.i, top.i))
    .toSorted((a, b) => a.i - b.i);
  const other = ranked.filter((x) => !family.includes(x));
  const ambiguous =
    top.overlap < 0.75 ||
    Boolean(other[0] && other[0].score > top.score - 0.07) ||
    family.length > 1;
  const resolve = strategy === "adaptive" && ambiguous;
  const limit = resolve ? 6 : 3;
  const chosen = family.length > limit ? [family[0]!, ...family.slice(1 - limit)] : family.slice();
  for (const x of other) {
    if (chosen.length >= limit) {
      break;
    }
    if (!resolve && x.score < top.score - 0.17) {
      break;
    }
    chosen.push(x);
  }
  return { ids: chosen.map((x) => x.i).toSorted((a, b) => a - b), resolve };
}
