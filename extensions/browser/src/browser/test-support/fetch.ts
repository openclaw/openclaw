import { createRequire } from "node:module";

type FetchLike = ((input: string | URL, init?: RequestInit) => Promise<Response>) & {
  mock?: unknown;
};

type BrowserTestFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

function isUsableFetch(value: unknown): value is FetchLike {
  return typeof value === "function" && !("mock" in (value as FetchLike));
}

function loadBrowserTestUndici(): typeof import("undici") {
  const require = createRequire(import.meta.url);
  const vitest = (globalThis as { vi?: { doUnmock?: (id: string) => void } }).vi;
  vitest?.doUnmock?.("undici/index.js");
  try {
    delete require.cache[require.resolve("undici/index.js")];
  } catch {}
  return require("undici/index.js") as typeof import("undici");
}

export function createBrowserTestClient() {
  const undici = loadBrowserTestUndici();
  const dispatcher = new undici.Agent();
  const fetch: typeof undici.fetch = (input, init) => undici.fetch(input, { ...init, dispatcher });
  return { fetch, close: () => dispatcher.close() };
}

export function getBrowserTestFetch(): BrowserTestFetch {
  const { fetch } = loadBrowserTestUndici();
  if (isUsableFetch(fetch)) {
    return (input, init) => fetch(input, init);
  }
  if (isUsableFetch(globalThis.fetch)) {
    return (input, init) => globalThis.fetch(input, init);
  }
  throw new TypeError("fetch is not a function");
}
