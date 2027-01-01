import { resolveSiteName } from "../agents/tools/web-search-provider-common.js";
import { sanitizeModelSpecialTokens, wrapWebContent } from "../security/external-content.js";
import {
  asOptionalObjectRecord,
  filterStringEntries,
  isRecord,
  normalizeOptionalString,
  normalizeTrimmedStringList,
} from "./string-coerce-runtime.js";

function resultRows(payload: unknown, count: number): Record<string, unknown>[] {
  const rows = asOptionalObjectRecord(payload)?.results;
  return (Array.isArray(rows) ? rows.filter(isRecord) : []).slice(0, count);
}

const string = (value: unknown) => (typeof value === "string" ? value : "");

function createWebSearchCodecs(render: (value: string) => string) {
  const prose = (text: string) => (text ? render(text) : "");
  return {
    "perplexity.search": {
      method: "POST",
      request(endpoint: string, query: string, count: number) {
        return { url: endpoint, body: { query, max_results: count } };
      },
      results(payload: unknown, count: number) {
        const rows = asOptionalObjectRecord(payload)?.results;
        return (Array.isArray(rows) ? rows.slice(0, count) : []).flatMap((value: unknown) => {
          const entry = asOptionalObjectRecord(value);
          if (typeof entry?.url !== "string") {
            return [];
          }
          return [
            {
              title: prose(string(entry.title)),
              url: entry.url,
              snippet: prose(string(entry.snippet)),
              published: string(entry.date) || undefined,
            },
          ];
        });
      },
    },
    "brave.search": {
      method: "GET",
      request(endpoint: string, query: string, count: number) {
        const url = new URL(endpoint);
        url.searchParams.set("q", query);
        url.searchParams.set("count", String(count));
        return { url: url.href };
      },
      results(payload: unknown, count: number) {
        return resultRows(asOptionalObjectRecord(payload)?.web, count).map((entry) => {
          const url = string(entry.url);
          return {
            title: prose(string(entry.title)),
            url,
            description: prose(string(entry.description)),
            published: string(entry.page_age) || undefined,
            siteName: resolveSiteName(url) || undefined,
          };
        });
      },
    },
    "exa.search": {
      method: "POST",
      request(endpoint: string, query: string, count: number) {
        const body: Record<string, unknown> = {
          query,
          numResults: count,
          type: "auto",
          contents: { highlights: true },
        };
        return { url: endpoint, body };
      },
      results(payload: unknown, count: number) {
        return resultRows(payload, count).map((entry) => {
          const url = string(entry.url);
          const summary = normalizeOptionalString(entry.summary) ?? "";
          const description =
            normalizeTrimmedStringList(entry.highlights).join("\n") ||
            summary ||
            normalizeOptionalString(entry.text) ||
            "";
          const highlightScores = Array.isArray(entry.highlightScores)
            ? entry.highlightScores.filter(
                (score): score is number => typeof score === "number" && Number.isFinite(score),
              )
            : [];
          return Object.assign(
            {
              title: prose(string(entry.title)),
              url,
              description: prose(description),
              published: string(entry.publishedDate) || undefined,
              siteName: resolveSiteName(url) || undefined,
            },
            summary ? { summary: prose(summary) } : {},
            highlightScores.length ? { highlightScores } : {},
          );
        });
      },
    },
    "parallel.search": {
      method: "POST",
      request(endpoint: string, query: string | string[], count: number) {
        const body: Record<string, unknown> = {
          search_queries: Array.isArray(query) ? query : [query],
          advanced_settings: { max_results: count },
        };
        return { url: endpoint, body };
      },
      results(payload: unknown, count: number) {
        return resultRows(payload, count).map((entry) => {
          const url = string(entry.url);
          const published = string(entry.publish_date);
          const excerpts = filterStringEntries(entry.excerpts).map(render);
          return Object.assign(
            {
              title: prose(string(entry.title)),
              url,
              description: excerpts.join("\n\n"),
              siteName: resolveSiteName(url) || undefined,
            },
            published ? { published } : {},
            excerpts.length ? { excerpts } : {},
          );
        });
      },
    },
    "searxng.search": {
      method: "GET",
      request(endpoint: string, query: string, _count: number) {
        const url = new URL(endpoint);
        url.searchParams.set("q", query);
        url.searchParams.set("format", "json");
        return { url: url.href };
      },
      results(payload: unknown, count: number) {
        const rows = asOptionalObjectRecord(payload)?.results;
        return (Array.isArray(rows) ? rows : [])
          .filter((entry): entry is Record<string, unknown> & { title: string; url: string } => {
            const row = asOptionalObjectRecord(entry);
            return typeof row?.url === "string" && typeof row.title === "string";
          })
          .slice(0, count)
          .map((entry) => ({
            title: render(entry.title),
            url: entry.url,
            snippet: prose(string(entry.content)),
            published: string(entry.publishedDate) || undefined,
            siteName: resolveSiteName(entry.url) || undefined,
            img_src: string(entry.img_src) || undefined,
          }));
      },
    },
  } as const;
}

export const nativeWebSearchCodecs = createWebSearchCodecs((text) => wrapWebContent(text));
export const plainWebSearchCodecs = createWebSearchCodecs(sanitizeModelSpecialTokens);
