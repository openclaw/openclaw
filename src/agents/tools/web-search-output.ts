import {
  asFiniteNumber as readFiniteNumber,
  parseDateStringTimestampMs,
} from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { Static } from "typebox";
import { Type } from "typebox";
import {
  truncateSanitizedExternalContent,
  wrapWebContent,
} from "../../security/external-content.js";
import {
  formatWebSearchNotConfiguredMessage,
  isMissingCredentialCode,
} from "../../web-search/runtime-error.js";
import { externalContentStamp, MAX_SEARCH_COUNT } from "./web-search-provider-common.js";

const WebSearchExternalContentSchema = Type.Object(
  {
    untrusted: Type.Literal(true),
    source: Type.Literal("web_search"),
    wrapped: Type.Literal(true),
    provider: Type.String(),
  },
  { additionalProperties: false },
);

const WebSearchResultSchema = Type.Object(
  {
    title: Type.String(),
    url: Type.String(),
    snippet: Type.Optional(Type.String()),
    published: Type.Optional(Type.String()),
    siteName: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const WebSearchCitationSchema = Type.Object(
  {
    url: Type.String(),
    title: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const WebSearchOutputSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("error"),
      provider: Type.String(),
      error: Type.Literal("provider_error"),
      retryable: Type.Optional(Type.Boolean()),
      message: Type.String(),
      docs: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("results"),
      provider: Type.String(),
      query: Type.String(),
      count: Type.Number(),
      tookMs: Type.Optional(Type.Number()),
      results: Type.Array(WebSearchResultSchema),
      externalContent: WebSearchExternalContentSchema,
      cached: Type.Optional(Type.Literal(true)),
      truncated: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("answer"),
      provider: Type.String(),
      query: Type.String(),
      tookMs: Type.Optional(Type.Number()),
      content: Type.String(),
      citations: Type.Optional(Type.Array(WebSearchCitationSchema)),
      externalContent: WebSearchExternalContentSchema,
      cached: Type.Optional(Type.Literal(true)),
      truncated: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("raw"),
      provider: Type.String(),
      data: Type.Unknown(),
    },
    { additionalProperties: false },
  ),
]);

type WebSearchOutput = Static<typeof WebSearchOutputSchema>;

const ENVELOPE_OPEN_RE =
  /^[ \t]*<<<EXTERNAL_UNTRUSTED_CONTENT id="[0-9a-f]+">>>[ \t]*\r?\n(?:Source: [^\n]*\r?\n---\r?\n)?/gmu;
const ENVELOPE_END_RE = /^[ \t]*<<<END_EXTERNAL_UNTRUSTED_CONTENT id="[0-9a-f]+">>>[ \t]*\r?\n?/gmu;
const WEB_SEARCH_OUTPUT_MAX_CHARS = 20_000;
const WEB_SEARCH_CITATION_MAX_COUNT = 20;
const WEB_SEARCH_CITATION_MAX_SCAN = 1_000;

type WebSearchOutputBudget = { remaining: number; truncated: boolean };

export function unwrapWebSearchOutputText(value: string): string {
  return value.replace(ENVELOPE_OPEN_RE, "").replace(ENVELOPE_END_RE, "").trim();
}

function toHttpUrl(value: string): string | undefined {
  if (value.length > 2_048) {
    return undefined;
  }
  const parsed = URL.parse(value);
  return parsed &&
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    parsed.href.length <= 2_048
    ? parsed.href
    : undefined;
}
const PUBLISHED_RE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.+Z-]{0,20})?$/u;

function wrapProse(value: string, budget?: WebSearchOutputBudget): string {
  let inner = unwrapWebSearchOutputText(value);
  if (budget) {
    const bounded = truncateSanitizedExternalContent(inner, budget.remaining);
    budget.truncated ||= bounded.truncated;
    budget.remaining -= bounded.text.length;
    inner = bounded.text;
  }
  return inner.length === 0 ? "" : wrapWebContent(inner, "web_search");
}

function consumeUrlBudget(url: string, budget: WebSearchOutputBudget): boolean {
  if (url.length > budget.remaining) {
    budget.truncated = true;
    return false;
  }
  budget.remaining -= url.length;
  return true;
}

function normalizeCitations(
  value: unknown,
  budget: WebSearchOutputBudget,
): Array<Static<typeof WebSearchCitationSchema>> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const citations: Array<Static<typeof WebSearchCitationSchema>> = [];
  let scanned = 0;
  for (const entry of value) {
    if (
      ++scanned > WEB_SEARCH_CITATION_MAX_SCAN ||
      citations.length >= WEB_SEARCH_CITATION_MAX_COUNT
    ) {
      budget.truncated = true;
      break;
    }
    const source = typeof entry === "string" ? { url: entry } : entry;
    if (!isRecord(source) || typeof source.url !== "string") {
      continue;
    }
    const url = toHttpUrl(source.url);
    if (!url || !consumeUrlBudget(url, budget)) {
      continue;
    }
    const citation: Static<typeof WebSearchCitationSchema> = { url };
    if (typeof source.title === "string") {
      citation.title = source.title;
    }
    citations.push(citation);
  }
  return citations;
}

function snapshotProviderResult(result: Record<string, unknown>): Record<string, unknown> | null {
  try {
    const serialized = JSON.stringify(result ?? {});
    const cloned: unknown = JSON.parse(serialized);
    return isRecord(cloned) ? cloned : {};
  } catch {
    return null;
  }
}

export function normalizeWebSearchOutput(params: {
  result: Record<string, unknown>;
  provider: string;
  query: string;
}): WebSearchOutput {
  const { provider } = params;
  const result = snapshotProviderResult(params.result);
  if (!result) {
    return {
      kind: "error",
      provider,
      error: "provider_error",
      message: wrapProse("web_search provider returned a value that could not be normalized."),
    };
  }
  const tookMs = readFiniteNumber(result.tookMs);
  const cached = result.cached === true ? true : undefined;
  const budget: WebSearchOutputBudget = {
    remaining: WEB_SEARCH_OUTPUT_MAX_CHARS,
    truncated: result.truncated === true,
  };
  const query = params.query;

  if (Object.hasOwn(result, "error")) {
    const rawError = truncateUtf16Safe(
      typeof result.error === "string"
        ? result.error
        : (JSON.stringify(result.error) ?? "provider_error"),
      2_000,
    );
    const rawMessage = typeof result.message === "string" ? result.message : rawError;
    const docs = typeof result.docs === "string" ? toHttpUrl(result.docs) : undefined;
    const detail = wrapProse(rawMessage === rawError ? rawError : `${rawError}: ${rawMessage}`, {
      remaining: 4_000,
      truncated: false,
    });
    return {
      kind: "error",
      provider,
      error: "provider_error",
      ...(result.error === "provider_error" && result.retryable === true
        ? { retryable: true }
        : {}),
      message: isMissingCredentialCode(result.error)
        ? `${formatWebSearchNotConfiguredMessage(provider)}\nProvider setup details:\n${detail}`
        : detail,
      ...(docs ? { docs } : {}),
    };
  }

  const rows = Array.isArray(result.results) ? result.results : undefined;
  const conformingRows = rows?.every(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) &&
      typeof entry.title === "string" &&
      typeof entry.url === "string" &&
      toHttpUrl(entry.url) !== undefined,
  );
  if (rows && conformingRows) {
    budget.truncated ||= rows.length > MAX_SEARCH_COUNT;
    const boundedRows = rows.slice(0, MAX_SEARCH_COUNT).flatMap((row) => {
      const url = toHttpUrl(row.url as string) as string;
      return consumeUrlBudget(url, budget) ? [{ row, url }] : [];
    });
    const prepared = boundedRows.map(({ row, url }) => {
      const snippet =
        typeof row.snippet === "string"
          ? row.snippet
          : typeof row.description === "string"
            ? row.description
            : Array.isArray(row.snippets)
              ? row.snippets
                  .filter((value): value is string => typeof value === "string")
                  .join("\n\n") || undefined
              : undefined;
      let published: string | undefined;
      if (typeof row.published === "string" && PUBLISHED_RE.test(row.published)) {
        const calendarDate = row.published.slice(0, 10);
        const timestamp = parseDateStringTimestampMs(calendarDate);
        if (timestamp !== undefined && new Date(timestamp).toISOString().startsWith(calendarDate)) {
          published = row.published;
        }
      }
      const title = row.title as string;
      const siteName = typeof row.siteName === "string" ? row.siteName : undefined;
      const proseChars = [title, snippet, siteName].reduce(
        (total, value) =>
          total +
          (value === undefined
            ? 0
            : truncateSanitizedExternalContent(
                unwrapWebSearchOutputText(value),
                Number.MAX_SAFE_INTEGER,
              ).text.length),
        0,
      );
      return { url, title, snippet, published, siteName, proseChars };
    });
    const order = prepared
      .map((entry, index) => ({ entry, index }))
      .toSorted((a, b) => a.entry.proseChars - b.entry.proseChars);
    const results: Array<Static<typeof WebSearchResultSchema>> = [];
    for (const [position, { entry, index }] of order.entries()) {
      const share = Math.floor(budget.remaining / (order.length - position));
      const rowBudget: WebSearchOutputBudget = { remaining: share, truncated: false };
      const title = wrapProse(entry.title, rowBudget);
      const siteName =
        entry.siteName === undefined ? undefined : wrapProse(entry.siteName, rowBudget);
      const normalizedRow: Static<typeof WebSearchResultSchema> = { title, url: entry.url };
      if (entry.snippet !== undefined) {
        normalizedRow.snippet = wrapProse(entry.snippet, rowBudget);
      }
      if (entry.published !== undefined) {
        normalizedRow.published = entry.published;
      }
      if (siteName !== undefined) {
        normalizedRow.siteName = siteName;
      }
      budget.remaining -= share - rowBudget.remaining;
      budget.truncated ||= rowBudget.truncated;
      results[index] = normalizedRow;
    }
    const rowsWereReduced = rows.length !== results.length;
    return {
      kind: "results",
      provider,
      query,
      count: rowsWereReduced ? results.length : (readFiniteNumber(result.count) ?? results.length),
      ...(tookMs !== undefined ? { tookMs } : {}),
      results,
      externalContent: externalContentStamp(provider),
      ...(cached ? { cached } : {}),
      ...(budget.truncated ? { truncated: true } : {}),
    };
  }

  if (typeof result.content === "string") {
    const citations = normalizeCitations(result.citations, budget);
    const content = wrapProse(result.content, budget);
    for (const citation of citations ?? []) {
      if (citation.title !== undefined) {
        citation.title = wrapProse(citation.title, budget);
      }
    }
    return {
      kind: "answer",
      provider,
      query,
      ...(tookMs !== undefined ? { tookMs } : {}),
      content,
      ...(citations !== undefined ? { citations } : {}),
      externalContent: externalContentStamp(provider),
      ...(cached ? { cached } : {}),
      ...(budget.truncated ? { truncated: true } : {}),
    };
  }

  return { kind: "raw", provider, data: result };
}
