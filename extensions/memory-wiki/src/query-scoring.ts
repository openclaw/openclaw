import type { MemoryReference, MemoryCitation } from "openclaw/plugin-sdk/memory-host-search";
import {
  normalizeLowercaseStringOrEmpty,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { sliceUtf16Safe, truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { assessClaimFreshness, isClaimContestedStatus } from "./claim-health.js";
import type {
  MemoryWikiCompiledCacheSnapshot,
  MemoryWikiCompiledClaim,
  MemoryWikiCompiledDigestPage,
} from "./compiled-cache.js";
import type { ParsedWikiMarkdown, WikiClaim, WikiPageSummary } from "./markdown.js";
import { isPersonLikePage } from "./person-page.js";

export type QueryableWikiPage = WikiPageSummary & {
  raw: string;
  parsed: ParsedWikiMarkdown;
};

export const WIKI_SEARCH_MODES = [
  "auto",
  "find-person",
  "route-question",
  "source-evidence",
  "raw-claim",
] as const;

export type WikiSearchMode = (typeof WIKI_SEARCH_MODES)[number];

const WIKI_SNIPPET_MAX_CHARS = 700;
const RELATED_BLOCK_PATTERN =
  /<!-- openclaw:wiki:related:start -->[\s\S]*?<!-- openclaw:wiki:related:end -->/g;
const MARKDOWN_FRONTMATTER_PATTERN = /^\s*---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const STRUCTURAL_MARKER_LINE_PATTERN = /^\s*<!--\s*openclaw:(?:wiki|human):[^>]*-->\s*$/;
const ROUTE_QUESTION_STOP_WORDS = new Set([
  "a",
  "about",
  "am",
  "an",
  "are",
  "ask",
  "asking",
  "be",
  "been",
  "being",
  "can",
  "could",
  "did",
  "do",
  "does",
  "for",
  "help",
  "how",
  "i",
  "in",
  "is",
  "know",
  "knows",
  "me",
  "my",
  "need",
  "needs",
  "of",
  "on",
  "or",
  "our",
  "question",
  "questions",
  "should",
  "the",
  "to",
  "us",
  "we",
  "what",
  "when",
  "where",
  "who",
  "whom",
  "whose",
  "why",
  "with",
  "would",
]);

export type WikiResultMetadata = {
  reference?: MemoryReference;
  lookup?: string;
  citations?: MemoryCitation[];
  title: string;
  kind: WikiPageSummary["kind"] | "memory";
  id?: string;
  sourceType?: string;
  provenanceMode?: string;
  sourcePath?: string;
  provenanceLabel?: string;
  updatedAt?: string;
};

export type WikiSearchResult = WikiResultMetadata & {
  score: number;
  snippet: string;
  startLine?: number;
  endLine?: number;
  citation?: string;
  memorySource?: string;
  searchMode?: WikiSearchMode;
  entityType?: string;
  canonicalId?: string;
  aliases?: string[];
  privacyTier?: string;
  matchedClaimId?: string;
  matchedClaimStatus?: string;
  matchedClaimConfidence?: number;
  evidenceKinds?: string[];
  evidenceSourceIds?: string[];
} & WikiResultSource;

export type WikiResultSource =
  | { corpus: "wiki"; path: string }
  | { corpus: "memory"; path: string; reference?: never; lookup?: never }
  | { corpus: "memory"; path?: never; reference: MemoryReference; lookup: string };

export function sortWikiSearchResults(results: WikiSearchResult[]): WikiSearchResult[] {
  return results.toSorted((left, right) => {
    if (left.score !== right.score) {
      return right.score - left.score;
    }
    return left.title.localeCompare(right.title);
  });
}

function normalizeWikiSearchText(value: string | undefined): string {
  return normalizeLowercaseStringOrEmpty(value).normalize("NFC");
}

function* snippetOffsets(text: string, starts: number[], ends: number[]) {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const { index, segment } of segmenter.segment(text)) {
    const lower = segment.toLowerCase();
    const canonical = lower.normalize("NFC");
    if (lower.length === segment.length && canonical === lower) {
      for (let i = 0; i < segment.length; i++) {
        starts.push(index + i);
        ends.push(index + i + 1);
      }
    } else {
      const sources = new Map<string, { start: number; end: number }[]>();
      let sourceEnd = index + segment.length;
      for (const char of Array.from(segment).toReversed()) {
        const start = sourceEnd - char.length;
        for (const part of char.toLowerCase().normalize("NFD")) {
          const positions = sources.get(part) ?? [];
          positions.push({ start, end: sourceEnd });
          sources.set(part, positions);
        }
        sourceEnd = start;
      }
      for (const char of canonical) {
        let first = index + segment.length;
        let end = index;
        for (const part of char.normalize("NFD")) {
          const source = sources.get(part)?.pop();
          first = Math.min(first, source?.start ?? index);
          end = Math.max(end, source?.end ?? index + segment.length);
        }
        starts.push(first);
        ends.push(end);
        if (char.length === 2) {
          starts.push(first);
          ends.push(end);
        }
      }
    }
    yield;
  }
}

function createSnippetLookup(text: string) {
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text);
  const blocks: {
    start: number;
    end: number;
    offset: number;
    starts: number[];
    ends: number[];
    offsets?: ReturnType<typeof snippetOffsets>;
  }[] = [];
  let start = 0;
  let offset = 0;
  function findBlock(index: number, key: "start" | "offset") {
    while ((key === "start" ? start : offset) <= index && start < text.length) {
      const boundary = segments.containing(start + 255);
      const end = boundary ? boundary.index + boundary.segment.length : text.length;
      blocks.push({ start, end, offset, starts: [], ends: [] });
      offset += text.slice(start, end).toLowerCase().normalize("NFC").length;
      start = end;
    }
    let low = 0;
    let high = blocks.length;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (blocks[mid]![key] <= index) {
        low = mid;
      } else {
        high = mid;
      }
    }
    return blocks[low]!;
  }
  function span(index: number) {
    const block = findBlock(index, "offset");
    const local = index - block.offset;
    block.offsets ??= snippetOffsets(text.slice(block.start, block.end), block.starts, block.ends);
    while (block.starts.length <= local) {
      if (block.offsets.next().done) {
        break;
      }
    }
    return {
      first: block.start + (block.starts[local] ?? local),
      end: block.start + (block.ends[local] ?? local + 1),
    };
  }
  return { span, seek: (source: number) => findBlock(source, "start").offset };
}

function findSnippetRange(text: string, phrase: string, tokens: string[], limit: number) {
  const lower = text.toLowerCase();
  const normalized = lower.normalize("NFC");
  const needsMapping = lower.length !== text.length || lower !== normalized;
  const offsets = needsMapping ? createSnippetLookup(text) : undefined;
  function findHit(term: string, from: number, minStart = 0) {
    if (!term || (!needsMapping && term.length > limit)) {
      return undefined;
    }
    const lowerBound = minStart && offsets ? offsets.seek(minStart) : minStart;
    let index = normalized.indexOf(term, Math.max(from, lowerBound));
    while (index >= 0) {
      let first = index;
      let end = index + term.length;
      if (offsets) {
        const left = offsets.span(index);
        const right = term.length === 1 ? left : offsets.span(index + term.length - 1);
        first = Math.min(left.first, right.first);
        end = Math.max(left.end, right.end);
        for (let i = index + 1; i < index + term.length - 1 && end - first <= limit; i++) {
          const span = offsets.span(i);
          first = Math.min(first, span.first);
          end = Math.max(end, span.end);
        }
      }
      if (first >= minStart && end - first <= limit) {
        return { term, index, first, end };
      }
      index = normalized.indexOf(term, index + 1);
    }
    return undefined;
  }
  const exact = findHit(phrase, 0);
  if (exact) {
    return exact;
  }
  let hits = tokens.map((term) => findHit(term, 0)).filter((hit) => hit !== undefined);
  let best = { first: 0, end: 0 };
  let bestCount = 0;
  while (hits.length > bestCount) {
    const first = hits.reduce((start, hit) => Math.min(start, hit.first), text.length);
    let end = first;
    let count = 0;
    let next = text.length;
    for (const hit of hits) {
      if (hit.end <= first + limit) {
        end = Math.max(end, hit.end);
        count++;
      } else {
        next = Math.min(next, hit.end - limit);
      }
    }
    if (count > bestCount) {
      best = { first, end };
      bestCount = count;
    }
    if (count === hits.length) {
      break;
    }
    hits = hits
      .map((hit) => (hit.first < next ? findHit(hit.term, hit.index + 1, next) : hit))
      .filter((hit) => hit !== undefined);
  }
  return best;
}

function boundWikiSnippet(text: string, queryLower: string, queryTokens: string[]): string {
  const limit = WIKI_SNIPPET_MAX_CHARS;
  if (text.length <= limit) {
    return text;
  }
  const { first, end } = findSnippetRange(text, queryLower, queryTokens, limit);
  if (end > limit) {
    const padding = Math.max(0, Math.floor((limit - (end - first)) / 2));
    const start = Math.min(end + padding, text.length) - limit;
    return sliceUtf16Safe(text, start, start + limit);
  }
  return truncateUtf16Safe(text, limit);
}

function buildSnippet(page: QueryableWikiPage, query: string): string {
  const queryLower = normalizeWikiSearchText(query);
  const queryTokens = buildQueryTokens(queryLower);
  const searchable = buildSearchableBody(page);
  const lines = searchable.split(/\r?\n/).filter((line) => line.trim().length > 0);
  let matchingLine = lines.find((line) =>
    lineMatchesQuery(normalizeWikiSearchText(line), queryLower, queryTokens),
  );
  if (matchingLine === undefined && queryTokens.length > 0) {
    let bestHits = 0;
    for (const line of lines) {
      const lineLower = normalizeWikiSearchText(line);
      const hits = queryTokens.filter((token) => lineLower.includes(token)).length;
      if (hits > bestHits) {
        bestHits = hits;
        matchingLine = line;
      }
    }
  }
  return matchingLine?.trim() || lines.find((line) => line.trim() !== "---")?.trim() || "";
}

function buildPageSearchFields(
  page: QueryableWikiPage | MemoryWikiCompiledDigestPage,
  relationships: WikiPageSummary["relationships"] | undefined,
): string[] {
  return [
    page.pageType ?? "",
    page.entityType ?? "",
    page.canonicalId ?? "",
    page.aliases?.join(" ") ?? "",
    page.sourceIds.join(" "),
    page.questions.join(" "),
    page.contradictions.join(" "),
    page.privacyTier ?? "",
    page.bestUsedFor?.join(" ") ?? "",
    page.notEnoughFor?.join(" ") ?? "",
    page.personCard?.canonicalId ?? "",
    page.personCard?.handles.join(" ") ?? "",
    page.personCard?.socials.join(" ") ?? "",
    page.personCard?.emails.join(" ") ?? "",
    page.personCard?.timezone ?? "",
    page.personCard?.lane ?? "",
    page.personCard?.askFor.join(" ") ?? "",
    page.personCard?.avoidAskingFor.join(" ") ?? "",
    page.personCard?.bestUsedFor.join(" ") ?? "",
    page.personCard?.notEnoughFor.join(" ") ?? "",
    relationships
      ?.flatMap((relationship) => [
        relationship.targetId ?? "",
        relationship.targetPath ?? "",
        relationship.targetTitle ?? "",
        relationship.kind ?? "",
        relationship.evidenceKind ?? "",
        relationship.note ?? "",
      ])
      .join(" ") ?? "",
  ];
}

function buildPageSearchText(page: QueryableWikiPage): string {
  return [
    page.title,
    page.relativePath,
    page.id ?? "",
    JSON.stringify(page.parsed.frontmatter),
    ...buildPageSearchFields(page, page.relationships),
    page.claims.map((claim) => claim.text).join(" "),
    page.claims.map((claim) => claim.id ?? "").join(" "),
    page.claims
      .flatMap((claim) =>
        claim.evidence.flatMap((evidence) => [
          evidence.kind ?? "",
          evidence.sourceId ?? "",
          evidence.path ?? "",
          evidence.lines ?? "",
          evidence.note ?? "",
          evidence.privacyTier ?? "",
        ]),
      )
      .join(" "),
  ]
    .filter(Boolean)
    .join("\n");
}

function buildSearchableBody(page: QueryableWikiPage): string {
  const body = page.parsed.hasFrontmatter
    ? page.parsed.body
    : page.raw.replace(MARKDOWN_FRONTMATTER_PATTERN, "");
  return body
    .replace(RELATED_BLOCK_PATTERN, "")
    .split(/\r\n?|\n/)
    .filter((line) => !STRUCTURAL_MARKER_LINE_PATTERN.test(line))
    .join("\n");
}

function buildQueryTokens(queryLower: string): string[] {
  return [
    ...new Set(
      queryLower
        .split(/[^\p{L}\p{N}\p{M}@._-]+/u)
        .map((token) => token.replace(/\.+$/u, ""))
        .filter((token) => token.length >= 2),
    ),
  ];
}

function buildRouteQuestionTokens(queryLower: string): string[] {
  const tokens = buildQueryTokens(queryLower);
  const routedTokens = tokens.filter((token) => !ROUTE_QUESTION_STOP_WORDS.has(token));
  return routedTokens.length > 0 ? routedTokens : tokens;
}

function lineMatchesQuery(
  lineLower: string,
  queryLower: string,
  queryTokens: readonly string[],
): boolean {
  if (queryLower.length > 0 && lineLower.includes(queryLower)) {
    return true;
  }
  return queryTokens.length > 0 && queryTokens.every((token) => lineLower.includes(token));
}

function buildDigestPageSearchText(
  page: MemoryWikiCompiledDigestPage,
  claims: MemoryWikiCompiledClaim[],
): string {
  return [
    page.title,
    page.path,
    page.id ?? "",
    ...buildPageSearchFields(page, page.topRelationships),
    claims.map((claim) => claim.text).join(" "),
    claims.map((claim) => claim.id ?? "").join(" "),
    claims.map((claim) => claim.evidenceKinds?.join(" ") ?? "").join(" "),
    claims.map((claim) => claim.privacyTiers?.join(" ") ?? "").join(" "),
  ]
    .filter(Boolean)
    .join("\n");
}

function isClaimTextOrIdMatch(
  claim: Pick<WikiClaim, "id" | "text">,
  queryLower: string,
  queryTokens: readonly string[] = buildQueryTokens(queryLower),
): boolean {
  const textLower = normalizeWikiSearchText(claim.text);
  if (lineMatchesQuery(textLower, queryLower, queryTokens)) {
    return true;
  }
  return lineMatchesQuery(normalizeWikiSearchText(claim.id), queryLower, queryTokens);
}

function scoreClaimMatch(params: {
  text: string;
  id?: string;
  confidence?: number;
  status?: string;
  freshnessLevel?: string;
  queryLower: string;
  queryTokens?: readonly string[];
}): number {
  let score = 0;
  if (normalizeWikiSearchText(params.text).includes(params.queryLower)) {
    score += 25;
  } else if (
    params.queryTokens?.length &&
    params.queryTokens.every((token) => normalizeWikiSearchText(params.text).includes(token))
  ) {
    score += 18;
  }
  if (normalizeWikiSearchText(params.id).includes(params.queryLower)) {
    score += 10;
  }
  if (params.confidence !== undefined) {
    score += Math.round(params.confidence * 10);
  }
  switch (params.freshnessLevel) {
    case "fresh":
      score += 8;
      break;
    case "aging":
      score += 4;
      break;
    case "stale":
      score -= 2;
      break;
    case "unknown":
      score -= 4;
      break;
    case undefined:
      break;
  }
  score += isClaimContestedStatus(params.status) ? -6 : 4;
  return score;
}

function hasAnyQueryMatch(
  values: readonly (string | undefined)[],
  queryLower: string,
  queryTokens: readonly string[],
) {
  return values.some((value) =>
    lineMatchesQuery(normalizeWikiSearchText(value), queryLower, queryTokens),
  );
}

function buildRouteQuestionFields(
  page: QueryableWikiPage | MemoryWikiCompiledDigestPage,
): string[] {
  const relationships = "relationships" in page ? page.relationships : page.topRelationships;
  return [
    page.personCard?.lane,
    ...(page.personCard?.askFor ?? []),
    ...(page.personCard?.avoidAskingFor ?? []),
    ...(page.bestUsedFor ?? []),
    ...(page.notEnoughFor ?? []),
    ...(page.personCard?.bestUsedFor ?? []),
    ...(page.personCard?.notEnoughFor ?? []),
    ...(relationships?.flatMap((relationship) => [
      relationship.kind,
      relationship.targetTitle,
      relationship.note,
    ]) ?? []),
  ].filter((value): value is string => Boolean(value));
}

function hasRouteQuestionMatch(values: readonly string[], queryLower: string): boolean {
  return hasAnyQueryMatch(values, queryLower, buildRouteQuestionTokens(queryLower));
}

export function buildDigestCandidatePaths(params: {
  snapshot: MemoryWikiCompiledCacheSnapshot;
  query: string;
  maxResults: number;
  mode: WikiSearchMode;
}): string[] {
  const queryLower = normalizeWikiSearchText(params.query);
  const queryTokens = buildQueryTokens(queryLower);
  const claimsByPage = new Map<string, MemoryWikiCompiledClaim[]>();
  for (const claim of params.snapshot.claims) {
    const current = claimsByPage.get(claim.pagePath) ?? [];
    current.push(claim);
    claimsByPage.set(claim.pagePath, current);
  }

  return params.snapshot.digest.pages
    .map((page) => {
      const claims = claimsByPage.get(page.path) ?? [];
      const metadataLower = normalizeWikiSearchText(buildDigestPageSearchText(page, claims));
      if (
        !lineMatchesQuery(metadataLower, queryLower, queryTokens) &&
        !(
          params.mode === "route-question" &&
          hasRouteQuestionMatch(buildRouteQuestionFields(page), queryLower)
        )
      ) {
        return { path: page.path, score: 0 };
      }
      const matchingClaims = getMatchingClaims(claims, queryLower, queryTokens, (claim) =>
        scoreClaimMatch({ ...claim, queryLower, queryTokens }),
      );
      const score = scorePage({
        page,
        claims,
        matchingClaims,
        queryLower,
        queryTokens,
        mode: params.mode,
      });
      return { path: page.path, score };
    })
    .filter((candidate) => candidate.score > 0)
    .toSorted((left, right) => {
      if (left.score !== right.score) {
        return right.score - left.score;
      }
      return left.path.localeCompare(right.path);
    })
    .slice(0, Math.max(params.maxResults * 4, 20))
    .map((candidate) => candidate.path);
}

function getMatchingClaims<Claim extends Pick<WikiClaim, "id" | "text">>(
  claims: readonly Claim[],
  queryLower: string,
  queryTokens: readonly string[],
  score: (claim: Claim) => number,
): Array<{ claim: Claim; score: number }> {
  return claims
    .filter((claim) => isClaimTextOrIdMatch(claim, queryLower, queryTokens))
    .map((claim) => ({ claim, score: score(claim) }))
    .toSorted((left, right) => right.score - left.score);
}

function scorePage(params: {
  page: QueryableWikiPage | MemoryWikiCompiledDigestPage;
  claims: readonly (WikiClaim | MemoryWikiCompiledClaim)[];
  matchingClaims: readonly { score: number }[];
  queryLower: string;
  queryTokens: readonly string[];
  mode: WikiSearchMode;
}): number {
  const { page, claims, matchingClaims, queryLower, queryTokens, mode } = params;
  const titleLower = normalizeWikiSearchText(page.title);
  const pathLower = normalizeWikiSearchText("relativePath" in page ? page.relativePath : page.path);
  const idLower = normalizeWikiSearchText(page.id);
  let score = 1;
  if (titleLower === queryLower) {
    score += 50;
  } else if (titleLower.includes(queryLower)) {
    score += 20;
  }
  if (pathLower.includes(queryLower)) {
    score += 10;
  }
  if (idLower.includes(queryLower)) {
    score += 20;
  }
  if (page.sourceIds.some((id) => normalizeWikiSearchText(id).includes(queryLower))) {
    score += 12;
  }
  const [bestMatchingClaim] = matchingClaims;
  if (bestMatchingClaim) {
    score += bestMatchingClaim.score;
    score += Math.min(10, (matchingClaims.length - 1) * 2);
  }
  switch (mode) {
    case "auto":
      break;
    case "find-person": {
      let modeScore = isPersonLikePage(page) ? 24 : -4;
      if (
        hasAnyQueryMatch(
          [
            page.canonicalId,
            ...(page.aliases ?? []),
            page.personCard?.canonicalId,
            ...(page.personCard?.handles ?? []),
            ...(page.personCard?.emails ?? []),
            ...(page.personCard?.socials ?? []),
          ],
          queryLower,
          queryTokens,
        )
      ) {
        modeScore += 24;
      }
      score += modeScore;
      break;
    }
    case "route-question": {
      let modeScore = isPersonLikePage(page) ? 14 : 0;
      if (hasRouteQuestionMatch(buildRouteQuestionFields(page), queryLower)) {
        modeScore += 32;
      }
      const relationshipCount =
        "relationships" in page ? page.relationships.length : (page.relationshipCount ?? 0);
      score += modeScore + Math.min(8, relationshipCount * 2);
      break;
    }
    case "source-evidence": {
      let modeScore = page.kind === "source" ? 22 : 0;
      const evidenceFields = claims.flatMap((claim) =>
        "evidence" in claim
          ? claim.evidence.flatMap((evidence) => [
              evidence.kind,
              evidence.sourceId,
              evidence.path,
              evidence.lines,
              evidence.note,
            ])
          : (claim.sourceIds ?? []).concat(claim.evidenceKinds ?? [], claim.privacyTiers ?? []),
      );
      if (
        hasAnyQueryMatch(
          [
            "sourcePath" in page ? page.sourcePath : undefined,
            ...page.sourceIds,
            ...evidenceFields,
          ],
          queryLower,
          queryTokens,
        )
      ) {
        modeScore += 30;
      }
      score += modeScore;
      break;
    }
    case "raw-claim":
      score += matchingClaims.length > 0 ? 42 : 0;
      break;
  }
  if (!("raw" in page)) {
    return score;
  }
  const metadataLower = normalizeWikiSearchText(buildPageSearchText(page));
  const rawLower = normalizeWikiSearchText(buildSearchableBody(page));
  const fields = [titleLower, pathLower, idLower, metadataLower, rawLower];
  const combinedLower = fields.join("\n");
  if (
    !fields.some((field) => field.includes(queryLower)) &&
    !(queryTokens.length > 0 && queryTokens.every((token) => combinedLower.includes(token))) &&
    !(
      mode === "route-question" && hasRouteQuestionMatch(buildRouteQuestionFields(page), queryLower)
    )
  ) {
    return 0;
  }
  score += Math.min(10, rawLower.split(queryLower).length - 1);
  for (const token of queryTokens) {
    if (titleLower.includes(token)) {
      score += 8;
    }
    if (pathLower.includes(token) || idLower.includes(token)) {
      score += 6;
    }
    if (metadataLower.includes(token)) {
      score += 4;
    }
    if (rawLower.includes(token)) {
      score += 1;
    }
  }
  return score;
}

function buildWikiProvenanceLabel(page: WikiPageSummary): string | undefined {
  if (page.sourceType === "memory-bridge-events") {
    return `bridge events: ${page.bridgeRelativePath ?? page.relativePath}`;
  }
  if (page.sourceType === "memory-bridge") {
    return `bridge: ${page.bridgeRelativePath ?? page.relativePath}`;
  }
  if (page.provenanceMode === "unsafe-local" || page.sourceType === "memory-unsafe-local") {
    return `unsafe-local: ${page.unsafeLocalRelativePath ?? page.relativePath}`;
  }
  return undefined;
}

export function buildWikiResultMetadata(page: WikiPageSummary) {
  const provenanceLabel = buildWikiProvenanceLabel(page);
  return {
    ...(page.id ? { id: page.id } : {}),
    ...(page.sourceType ? { sourceType: page.sourceType } : {}),
    ...(page.provenanceMode ? { provenanceMode: page.provenanceMode } : {}),
    ...(page.sourcePath ? { sourcePath: page.sourcePath } : {}),
    ...(provenanceLabel ? { provenanceLabel } : {}),
    ...(page.updatedAt ? { updatedAt: page.updatedAt } : {}),
    ...(page.entityType ? { entityType: page.entityType } : {}),
    ...(page.canonicalId ? { canonicalId: page.canonicalId } : {}),
    ...(page.aliases.length > 0 ? { aliases: [...page.aliases] } : {}),
    ...(page.privacyTier ? { privacyTier: page.privacyTier } : {}),
  };
}

export function toWikiSearchResult(
  page: QueryableWikiPage,
  query: string,
  mode: WikiSearchMode,
): WikiSearchResult {
  const queryLower = normalizeWikiSearchText(query);
  const queryTokens = buildQueryTokens(queryLower);
  const matchingClaims = getMatchingClaims(page.claims, queryLower, queryTokens, (claim) =>
    scoreClaimMatch({
      ...claim,
      freshnessLevel: assessClaimFreshness({ page, claim }).level,
      queryLower,
      queryTokens,
    }),
  );
  const matchingClaim = matchingClaims[0]?.claim;
  return {
    corpus: "wiki",
    path: page.relativePath,
    title: page.title,
    kind: page.kind,
    score: scorePage({ page, claims: page.claims, matchingClaims, queryLower, queryTokens, mode }),
    snippet: boundWikiSnippet(
      matchingClaim?.text ?? buildSnippet(page, query),
      queryLower,
      mode === "route-question" ? buildRouteQuestionTokens(queryLower) : queryTokens,
    ),
    searchMode: mode,
    ...buildWikiResultMetadata(page),
    ...(matchingClaim
      ? {
          ...(matchingClaim.id ? { matchedClaimId: matchingClaim.id } : {}),
          ...(matchingClaim.status ? { matchedClaimStatus: matchingClaim.status } : {}),
          ...(matchingClaim.confidence !== undefined
            ? { matchedClaimConfidence: matchingClaim.confidence }
            : {}),
          evidenceKinds: uniqueStrings(
            matchingClaim.evidence.flatMap((evidence) => evidence.kind ?? []),
          ),
          evidenceSourceIds: uniqueStrings(
            matchingClaim.evidence.flatMap((evidence) => evidence.sourceId ?? []),
          ),
        }
      : {}),
  };
}
