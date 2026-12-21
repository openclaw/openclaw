export type Strategy = "hybrid" | "compact" | "timeline" | "adaptive";
export type Vector = number[];
const tokens = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
export function cosine(a: Vector, b: Vector) {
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

// Give distinct query terms a chance to retrieve independent attributes.
// Contextual mode also uses order-independent term co-occurrence. The host model decides which
// temporal operation (if any) to apply, never the lexical index.
export function coverage(
  notes: string[],
  query: string,
  vectors: Vector[],
  contextual = false,
  balanced = false,
  reliable = false,
) {
  const words = notes.map(tokens),
    queryTerms = [...new Set(tokens(query))];
  const freq = new Map<string, number>();
  for (const row of words) {
    for (const w of new Set(row)) {
      freq.set(w, (freq.get(w) ?? 0) + 1);
    }
  }
  const idf = (w: string) => Math.log((notes.length + 1) / (1 + (freq.get(w) ?? 0)));
  // Frequent connective words should not imply another requested field.
  // Keep the softer cutoff for short ledgers and broad queries.
  const eligible = queryTerms.filter((w) => freq.has(w) && idf(w) > 0.55);
  const specific = eligible.filter((w) => freq.get(w)! <= notes.length / (balanced ? 5 : 10));
  const terms = contextual && notes.length >= 40 && specific.length >= 2 ? specific : eligible;
  // Independent rare terms can pin a single record even when incidental
  // overlap in other records has a high semantic score.
  if (balanced && specific.length >= 2) {
    const exact = words.flatMap((row, i) => (specific.every((w) => row.includes(w)) ? [i] : []));
    if (exact.length === 1) {
      return { ids: exact, temporal: false };
    }
  }
  // Resolve co-occurring phrases before weaker single-word matches
  // can group unrelated subjects into a false timeline.
  if (reliable && notes.length >= 12 && specific.length >= 2) {
    const queryWords = tokens(query);
    const rare = new Set(specific);
    let candidates: number[] | undefined;
    for (let j = 1; j < queryWords.length; j++) {
      const first = queryWords[j - 1]!;
      const second = queryWords[j]!;
      if (first === second || !rare.has(first) || !rare.has(second)) {
        continue;
      }
      const hits = words.flatMap((row, i) =>
        row.some((w, k) => w === first && row[k + 1] === second) ? [i] : [],
      );
      if (hits.length > 0) {
        const previous: number[] | undefined = candidates;
        candidates = previous ? previous.filter((id: number) => hits.includes(id)) : hits;
      }
    }
    if (candidates?.length === 1) {
      return { ids: candidates, temporal: false };
    }
  }
  const mass = terms.reduce((n, w) => n + idf(w), 0) || 1;
  const q = vectors[notes.length];
  const rows = words
    .map((row, i) => {
      const matches = terms.filter((w) => row.includes(w));
      const weight = matches.reduce((n, w) => n + idf(w), 0) / mass;
      const similarity = q && vectors[i] ? cosine(vectors[i]!, q) : 0;
      const score =
        contextual && terms.length <= 1 && q
          ? 0.38 * weight + 0.62 * similarity
          : 0.58 * weight + 0.42 * similarity;
      return { i, matches, weight, score };
    })
    .toSorted((a, b) => b.score - a.score || b.i - a.i);
  const best = rows[0];
  if (!best) {
    return { ids: [], temporal: false };
  }
  const same = (i: number, j: number) => {
    const row = words[i]!,
      other = words[j]!;
    if (contextual && notes.length > 6) {
      // Two independently discriminating terms can identify a recurring
      // attribute even when the subject, predicate and value move around.
      const shared = terms.filter((w) => idf(w) > 1 && row.includes(w) && other.includes(w));
      for (const [k, a] of shared.entries()) {
        for (const b of shared.slice(k + 1)) {
          const count = words.filter((list) => list.includes(a) && list.includes(b)).length;
          if (count < Math.min(freq.get(a)!, freq.get(b)!) && count <= 24) {
            return true;
          }
        }
      }
      return false;
    }
    let n = 0;
    while (n < row.length && row[n] === other[n]) {
      n++;
    }
    return n >= 3 && (notes.length <= 6 || row.slice(0, n).filter((w) => idf(w) > 1).length >= 2);
  };
  const picked = [best];
  const covered = new Set(best.matches);
  while (covered.size < terms.length && picked.length < 3) {
    const next = rows
      .filter(
        (r) =>
          !picked.some((p) => p.i === r.i || same(p.i, r.i)) &&
          r.score >= best.score * 0.63 &&
          r.matches.some((w) => !covered.has(w)) &&
          r.matches.some((w) => covered.has(w)),
      )
      .map((r) => ({
        r,
        gain: r.matches.reduce((v, w) => v + (covered.has(w) ? 0 : idf(w)), 0) / mass + r.score,
      }))
      .toSorted((a, b) => b.gain - a.gain)[0]?.r;
    if (!next) {
      break;
    }
    picked.push(next);
    for (const w of next.matches) {
      covered.add(w);
    }
  }
  const family = (i: number) =>
    rows
      .filter((r) => r.i === i || same(i, r.i))
      .map((r) => r.i)
      .toSorted((a, b) => a - b);
  if (picked.length > 1) {
    return {
      ids: picked.map((p) => family(p.i).at(-1)!).toSorted((a, b) => a - b),
      temporal: false,
    };
  }
  const versions = family(best.i);
  if (versions.length > 1 && (best.matches.length >= 2 || notes.length <= 6)) {
    return { ids: versions, temporal: true };
  }
  const ids = rows
    .slice(0, 3)
    .filter((r) => best.weight < 0.98 || best.matches.length < 2 || r.weight >= 0.97)
    .map((r) => r.i);
  return { ids: ids.toSorted((a, b) => a - b), temporal: false };
}

export function versionWindow(ids: number[], mode: string) {
  if (mode === "LATEST") {
    return ids.slice(-1);
  }
  if (mode === "FIRST") {
    return ids.slice(0, 1);
  }
  if (mode === "PAIR" || mode === "PRIOR") {
    return ids.slice(-2);
  }
  return ids.slice(-3);
}

// Bound local embedding work to matching postings when possible. Return
// dense text indices so the vectors cannot change chronological identity.
export function embeddingPool(notes: string[], query: string) {
  const q = new Set(tokens(query));
  const postings = new Map<string, number[]>();
  for (const [i, note] of notes.entries()) {
    for (const w of new Set(tokens(note))) {
      if (!q.has(w)) {
        continue;
      }
      const list = postings.get(w) ?? [];
      list.push(i);
      postings.set(w, list);
    }
  }
  const rare = [...postings.values()].filter((r) => r.length <= Math.max(3, notes.length * 0.2));
  if (rare.length > 1) {
    const exact = rare[0]!.filter((i) => rare.every((list) => list.includes(i)));
    if (exact.length === 1) {
      return [];
    }
  }
  const candidates = new Set(rare.flat());
  return candidates.size ? [...candidates].toSorted((a, b) => a - b) : notes.map((_, i) => i);
}
