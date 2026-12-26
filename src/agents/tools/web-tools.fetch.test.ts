import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { EnvHttpProxyAgent } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { LookupFn } from "../../infra/net/ssrf.js";
import * as logger from "../../logger.js";
import type { WebFetchProviderToolDefinition } from "../../plugin-sdk/provider-web-fetch.js";
import { resolveRequestUrl } from "../../plugin-sdk/request-url.js";
import { GatewayAccessSecretResolutionError } from "../../secrets/resolve-errors.js";
import { withFetchPreconnect } from "../../test-utils/fetch-mock.js";
import { filterToolsByPolicy } from "../tool-operation-policy.js";
import * as webGuardedFetch from "./web-guarded-fetch.js";
const { extractReadableContentMock, resolveWebFetchDefinitionMock } = vi.hoisted(() => ({
  extractReadableContentMock: vi.fn(),
  resolveWebFetchDefinitionMock: vi.fn(),
}));

vi.mock("../../web-fetch/content-extractors.runtime.js", () => ({
  extractReadableContent: extractReadableContentMock,
}));
vi.mock("../../web-fetch/runtime.js", () => ({
  resolveWebFetchDefinition: resolveWebFetchDefinitionMock,
}));
import { createWebFetchTool } from "./web-fetch.js";

const WEB_FETCH_SPILL_MAX_CHARS = 2_000_000;
const EMPTY_HTML = "<!doctype html><html><head></head><body></body></html>";
const BROWSER_FIRST = "If the browser tool is available this turn, use it to open the page first.";
const READ_FAILURE =
  "If it is unavailable or cannot read the page, tell the user the page could not be read";
const DIRECT_NEXT_STEP = `${BROWSER_FIRST} ${READ_FAILURE}.`;
const PUBLIC_NEXT_STEP = `${BROWSER_FIRST} ${READ_FAILURE} and they can set up a fetch provider in Plugins, Web category.`;

const lookupMock = vi.fn();

function textResponse(
  text: BodyInit,
  contentType: string | null = "text/plain; charset=utf-8",
  status = 200,
): Response {
  return new Response(text, {
    status,
    headers: contentType ? { "content-type": contentType } : undefined,
  });
}
function installMockFetch(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
) {
  const mockFetch = vi.fn(impl);
  global.fetch = withFetchPreconnect(mockFetch);
  return mockFetch;
}

function createFetchTool(
  fetchOverrides: Record<string, unknown> = {},
  hostnameAllowlist?: string[],
  gateway?: OpenClawConfig["gateway"],
) {
  return createWebFetchTool({
    config: {
      gateway,
      tools: { web: { fetch: { cacheTtlMinutes: 0, provider: "test-fetch", ...fetchOverrides } } },
    },
    sandboxed: false,
    lookupFn: lookupMock as unknown as LookupFn,
    hostnameAllowlistRef: { value: hostnameAllowlist },
  });
}

function installResponse(
  body: BodyInit,
  contentType: string | null = "text/plain; charset=utf-8",
  status = 200,
) {
  return installMockFetch(async () => textResponse(body, contentType, status));
}

function mockProvider(
  execute: WebFetchProviderToolDefinition["execute"],
  provider: { id: string; label?: string } = { id: "test-fetch", label: "Test Fetch" },
) {
  resolveWebFetchDefinitionMock.mockReturnValue({
    provider,
    definition: { description: provider.id, parameters: {}, execute },
  });
}

type FetchDetails = {
  text: string;
  title?: string;
  truncated: boolean;
  extractor: string;
  contentType?: string;
  warning?: string;
  nextStep?: string;
  spill?: { path: string; chars: number; truncated?: true };
};

async function fetchPage(
  path: string,
  overrides: Record<string, unknown> = {},
  args: { extractMode?: "text" | "markdown"; maxChars?: number } = {},
) {
  const result = await createFetchTool(overrides)?.execute("call", {
    url: `https://example.com/${path}`,
    ...args,
  });
  return { result, details: result?.details as FetchDetails };
}

async function readSpill(details: FetchDetails, chars: number) {
  assert(details.spill, "expected spill");
  expect(details.spill).toMatchObject({ chars, truncated: true });
  const text = await readFile(details.spill.path, "utf8");
  await rm(details.spill.path, { force: true });
  return text;
}

async function abortPendingFetch(reason?: Error) {
  const updates = vi.fn();
  const controller = new AbortController();
  const result = createFetchTool()
    ?.execute("call", { url: "https://example.com/" }, controller.signal, updates)
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort(reason);
  await vi.advanceTimersByTimeAsync(5000);
  expect(updates).not.toHaveBeenCalled();
  return await result;
}

const priorFetch = global.fetch;

beforeEach(() => {
  vi.stubEnv("FIRECRAWL_API_KEY", "");
  extractReadableContentMock.mockReset();
  extractReadableContentMock.mockResolvedValue(null);
  resolveWebFetchDefinitionMock.mockReset();
  resolveWebFetchDefinitionMock.mockReturnValue(null);
  lookupMock.mockResolvedValue([
    { address: "93.184.216.34", family: 4 },
    { address: "93.184.216.35", family: 4 },
  ]);
});

afterEach(() => {
  vi.useRealTimers();
  global.fetch = priorFetch;
  lookupMock.mockReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("web_fetch extraction fallbacks", () => {
  it("disables web_fetch when explicitly disabled", () => {
    expect(createFetchTool({ enabled: false })).toBeNull();
  });

  it("cancels typed progress when fetches finish before the progress threshold", async () => {
    vi.useFakeTimers();
    installResponse("Loaded quickly");
    const updates = vi.fn();
    const tool = createFetchTool();
    expect(tool).toMatchObject({ name: "web_fetch", resultContentSource: "network" });
    await tool?.execute("call", { url: "https://example.com/" }, undefined, updates);
    await vi.advanceTimersByTimeAsync(5000);
    expect(updates).not.toHaveBeenCalled();
  });

  it.each(["request", "body"] as const)(
    "cancels progress and fallback during %s",
    async (phase) => {
      vi.useFakeTimers();
      const providerExecute = vi.fn(async () => ({ text: "provider fallback" }));
      mockProvider(providerExecute, { id: "firecrawl" });
      installMockFetch(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (phase === "request") {
          return await new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
            setTimeout(() => resolve(textResponse("Loaded page")), 6000);
          });
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial body"));
            const lateTimer = setTimeout(() => {
              controller.enqueue(new TextEncoder().encode("late body"));
              controller.close();
            }, 6000);
            init?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(lateTimer);
                controller.error(new Error("body aborted"));
              },
              { once: true },
            );
          },
        });
        return textResponse(body);
      });
      const error = await abortPendingFetch(phase === "body" ? new Error("cancelled") : undefined);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(phase === "body" ? "cancelled" : "aborted");
      expect(resolveWebFetchDefinitionMock).not.toHaveBeenCalled();
      expect(providerExecute).not.toHaveBeenCalled();
    },
  );

  it("keeps fetch execution alive when progress subscribers throw", async () => {
    vi.useFakeTimers();
    installMockFetch(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 6000);
      });
      return textResponse("Loaded page");
    });
    const tool = createFetchTool();
    const onUpdate = vi.fn(() => {
      throw new Error("subscriber failed");
    });
    const resultPromise = tool?.execute(
      "call",
      { url: "https://example.com/" },
      undefined,
      onUpdate,
    );
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(resultPromise).resolves.toBeTruthy();
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("does not split an emoji at the web_fetch spill file cap", async () => {
    const prefix = "x".repeat(WEB_FETCH_SPILL_MAX_CHARS - 1);
    const fullText = `${prefix}${String.fromCodePoint(0x1f600)}tail`;
    installResponse(fullText);

    const { details } = await fetchPage("spill-utf16", {
      maxChars: 500,
      maxResponseBytes: WEB_FETCH_SPILL_MAX_CHARS + 1_000,
    });

    expect(details.text).toContain(`Spilled first ${WEB_FETCH_SPILL_MAX_CHARS - 1} chars.`);
    const spilledText = await readSpill(details, WEB_FETCH_SPILL_MAX_CHARS - 1);
    expect(spilledText).toContain(prefix);
    expect(spilledText).not.toContain(String.fromCodePoint(0x1f600));
    expect(spilledText).not.toContain(String.fromCharCode(0xd83d));
  });

  it("returns the rest of a cached page after the download limit is raised", async () => {
    installResponse("x".repeat(40_000));
    const options = { cacheTtlMinutes: 1, maxChars: 50_000, maxCharsCap: 50_000 };
    const fetchWithLimit = (maxResponseBytes: number) =>
      fetchPage("cached-byte-cap", { ...options, maxResponseBytes });
    expect((await fetchWithLimit(32_000)).details).toMatchObject({ rawLength: 32_000 });
    expect((await fetchWithLimit(64_000)).details).toMatchObject({ rawLength: 40_000 });
  });

  it("reuses cached pages only when the readability setting matches", async () => {
    const requests = installResponse(EMPTY_HTML, "text/html");
    extractReadableContentMock.mockResolvedValue({ extractor: "readability", text: "Article" });
    mockProvider(async () => ({ text: "Provider content" }));
    const load = (readability: boolean) =>
      fetchPage("cached-readability", { cacheTtlMinutes: 1, readability });

    expect((await load(true)).details.text).toContain("Article");
    expect((await load(false)).details.text).toContain("Provider content");
    expect((await load(false)).details).toMatchObject({ cached: true });
    expect(requests).toHaveBeenCalledTimes(2);
  });

  it("bounds endless response streams and marks their spills as partial", async () => {
    const fullText = "z".repeat(40_000);
    const chunk = new TextEncoder().encode(fullText);
    installResponse(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(chunk);
        },
      }),
    );

    const { details } = await fetchPage("byte-cap", {
      maxChars: 500,
      maxResponseBytes: 128,
    });

    expect(details.text).toContain("Spilled available content from truncated response.");
    expect(details.warning).toContain("Response body incomplete after 32000 bytes");
    const spilledText = await readSpill(details, 32_000);
    expect(spilledText).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/);
    expect(spilledText).not.toContain(fullText);
  });

  it("uses the real http-equiv charset, not a decoy in unrelated metadata", async () => {
    const japanese = "\x93\xfa\x96\x7b\x8c\xea";
    const html = `<html><head><meta name="description" content="charset=UTF-8"><meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS"><title>${japanese}</title></head><body>${japanese}</body></html>`;
    installResponse(Buffer.from(html, "latin1"), "text/html");

    const { details } = await fetchPage("shift-jis", undefined, { extractMode: "text" });
    const output = `${details.title ?? ""}\n${details.text ?? ""}`;

    expect(output).toContain("日本語");
    expect(output).not.toContain("�");
  });

  it.each([false, true])(
    "uses env proxy dispatch only with explicit trust (%s)",
    async (trusted) => {
      vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:7890");
      const mockFetch = installResponse("proxy body");
      const tool = createFetchTool(trusted ? { useTrustedEnvProxy: true } : {});

      await tool?.execute?.("call", { url: "https://example.com/proxy" });

      const dispatcher = (
        mockFetch.mock.calls[0]?.[1] as (RequestInit & { dispatcher?: unknown }) | undefined
      )?.dispatcher;
      if (!dispatcher) {
        throw new Error("expected SSRF dispatcher");
      }
      expect(dispatcher instanceof EnvHttpProxyAgent).toBe(trusted);
    },
  );

  it.each([
    { status: 204, contentType: "application/pdf" },
    { status: 205, contentType: "text/html" },
    { status: 200, contentType: "text/plain" },
  ])(
    "distinguishes HTTP $status from an empty representation before provider fallback",
    async ({ status, contentType }) => {
      const direct = installMockFetch(
        async () => new Response(null, { status, headers: { "content-type": contentType } }),
      );
      const provider = vi.fn(async () => ({ text: "Recovered content" }));
      mockProvider(provider);
      const { details } = await fetchPage("empty-http-" + status);
      expect(direct).toHaveBeenCalledOnce();
      if (status === 200) {
        expect(provider).toHaveBeenCalledOnce();
        expect(details.text).toContain("Recovered content");
        return;
      }
      expect(resolveWebFetchDefinitionMock).not.toHaveBeenCalled();
      expect(provider).not.toHaveBeenCalled();
      expect(extractReadableContentMock).not.toHaveBeenCalled();
      expect(details).toMatchObject({ status, contentType, extractor: "raw", rawLength: 0 });
      expect(details.nextStep).toBeUndefined();
      expect(details.warning).toBeUndefined();
    },
  );

  it("returns readable HTML content", async () => {
    installResponse(EMPTY_HTML, "text/html");
    extractReadableContentMock.mockResolvedValue({
      extractor: "readability",
      text: "readability content",
    });
    const provider = vi.fn(async () => ({ text: "unexpected" }));
    mockProvider(provider);
    const { details } = await fetchPage("readable");
    expect(provider).not.toHaveBeenCalled();
    expect(resolveWebFetchDefinitionMock).not.toHaveBeenCalled();
    expect(lookupMock).toHaveBeenCalledOnce();
    expect(details).toMatchObject({
      extractor: "readability",
      text: expect.stringContaining("readability content"),
    });
  });

  describe("thin JavaScript pages", () => {
    const SPA_SHELL =
      '<!doctype html><html><head><title>Docs</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
    const SHORT_PAGE = '<html><body><h1>Pricing</h1><script src="/app.js"></script></body></html>';
    const ARTICLE = `Release notes. ${"The full article body explains the change in detail. ".repeat(60)}`;

    function mockReadability(text: string) {
      extractReadableContentMock.mockResolvedValue({ extractor: "readability", text });
    }

    it("uses the fetch provider when Readability only finds a loading placeholder", async () => {
      const direct = installResponse(SPA_SHELL, "text/html");
      mockReadability("Loading…");
      const providerExecute = vi.fn(async () => ({ text: ARTICLE }));
      mockProvider(providerExecute);

      const { details } = await fetchPage("spa-docs");

      expect(providerExecute).toHaveBeenCalledOnce();
      expect(direct).toHaveBeenCalledBefore(providerExecute);
      expect(lookupMock).toHaveBeenCalledOnce();
      expect(details).toMatchObject({
        extractor: "test-fetch",
        text: expect.stringContaining("The full article body"),
      });
      expect(details.warning).toBeUndefined();
    });

    it.each([
      ["has no more text", async () => ({ text: "Hi" })],
      [
        "returns another placeholder",
        async () => ({ text: "Please enable JavaScript to continue." }),
      ],
      [
        "throws",
        async () => {
          throw new Error("provider down");
        },
      ],
      ["is not configured", null],
    ] as const)(
      "keeps the direct result and warns when the provider %s",
      async (label, execute) => {
        installResponse(SPA_SHELL, "text/html");
        mockReadability("Loading...");
        if (execute) {
          mockProvider(execute);
        }

        const { details } = await fetchPage(`thin-${label.replaceAll(" ", "-")}`, {
          provider: execute ? "test-fetch" : undefined,
        });
        expect(details.nextStep).toBe(execute ? DIRECT_NEXT_STEP : PUBLIC_NEXT_STEP);

        expect(details).toMatchObject({
          extractor: "readability",
          text: expect.stringContaining("Loading..."),
          warning: expect.stringContaining("appears to need JavaScript"),
        });
        expect(details).not.toHaveProperty("spill");
      },
    );

    it.each([
      ["text/html", "readability", SPA_SHELL, "appears to need JavaScript"],
      ["text/plain", "raw", "", "no readable text"],
      ["text/html", "raw", "", "no readable text"],
      ["application/xhtml+xml", "raw", "  ", "no readable text"],
    ])(
      "keeps the header-routed %s representation with the %s extractor",
      async (contentType, extractor, body, warning) => {
        installResponse(body, contentType);
        if (body === SPA_SHELL) {
          mockReadability("Loading...");
        }
        const providerExecute = vi.fn(async () => ({ text: ARTICLE }));
        mockProvider(providerExecute);

        const { details } = await fetchPage("thin-with-headers", {
          headers: { "X-Route": "internal" },
        });

        expect(providerExecute).not.toHaveBeenCalled();
        expect(details).toMatchObject({
          extractor,
          warning: expect.stringContaining(warning),
          nextStep: DIRECT_NEXT_STEP,
        });
      },
    );

    it("tries the provider for short text but does not warn when it cannot help", async () => {
      installResponse(SHORT_PAGE, "text/html");
      mockReadability("Pricing");
      const providerExecute = vi.fn(async () => ({ text: "" }));
      mockProvider(providerExecute);

      const { details } = await fetchPage("short-page");

      expect(providerExecute).toHaveBeenCalledOnce();
      expect(details).toMatchObject({ extractor: "readability" });
      expect(details.warning).toBeUndefined();
    });

    it.each([
      [
        "a full article",
        `<html><body><article>${ARTICLE}</article><div id="app"></div><script src="/a.js"></script></body></html>`,
        ARTICLE,
      ],
      [
        "a short page with no scripts",
        "<html><body><p>Short note.</p></body></html>",
        "Short note.",
      ],
      [
        "a short help page that mentions JavaScript",
        "<html><body><p>To use the dashboard, enable JavaScript in your browser. Then reload the dashboard.</p></body></html>",
        "To use the dashboard, enable JavaScript in your browser. Then reload the dashboard.",
      ],
    ])("does not call the provider for %s", async (label, html, text) => {
      installResponse(html, "text/html");
      mockReadability(text);
      const providerExecute = vi.fn(async () => ({ text: `${ARTICLE} extra` }));
      mockProvider(providerExecute);

      const { details } = await fetchPage(`unchanged-${label.replaceAll(" ", "-")}`);

      expect(providerExecute).not.toHaveBeenCalled();
      expect(details.extractor).toBe("readability");
      expect(details.warning).toBeUndefined();
    });
  });

  it.each([
    [undefined, "application/pdf"],
    ["missing-fetch", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ])(
    "explains unavailable fallback for a public document and empty response (%s)",
    async (provider, contentType) => {
      installResponse("document", contentType);
      await expect(fetchPage("document-warning", { provider })).rejects.toThrow(PUBLIC_NEXT_STEP);
      installResponse("");
      expect(
        (await fetchPage("empty-warning", { provider }, { maxChars: 100 })).details.nextStep,
      ).toBe(PUBLIC_NEXT_STEP);
      installResponse(EMPTY_HTML, "text/html");
      await expect(
        fetchPage("readability-warning", { readability: false, provider }),
      ).rejects.toThrow(PUBLIC_NEXT_STEP);
    },
  );

  it("renders the current Control UI destination even for a cached unreadable response", async () => {
    const fetch = installResponse("");
    const fetchConfig = { provider: undefined, cacheTtlMinutes: 1 };
    const args = { url: "https://example.com/cached-recovery" };
    const linked = createFetchTool(fetchConfig, undefined, {
      publicOrigin: "https://control.example.com",
      controlUi: { basePath: "/claw/" },
    });
    const browser = { name: "browser", execute: vi.fn() };
    const allowed = filterToolsByPolicy([linked!, browser], { allow: ["web_fetch", "browser"] });
    expect(allowed.map((tool) => tool.name)).toEqual(["web_fetch", "browser"]);
    const first = await allowed[0]!.execute("linked", args);
    expect(first.details).toMatchObject({
      nextStep: expect.stringContaining("https://control.example.com/claw/plugins?category=web"),
    });
    const denied = filterToolsByPolicy([createFetchTool(fetchConfig)!, browser], {
      deny: ["browser"],
    });
    expect(denied.map((tool) => tool.name)).toEqual(["web_fetch"]);
    const cached = await denied[0]!.execute("unlinked", args);
    expect(cached.details).toMatchObject({ cached: true, nextStep: PUBLIC_NEXT_STEP });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("preserves a provider execution error and gives the next step for a public document", async () => {
    installResponse("%PDF-1.6", "application/pdf");
    mockProvider(async () => {
      throw new Error("provider offline");
    });
    await expect(fetchPage("provider-offline")).rejects.toThrow(
      "Fetch provider test-fetch failed: provider offline\n" + DIRECT_NEXT_STEP,
    );
  });

  it.each([
    ["disabled", "Readability disabled"],
    ["empty", "Fetch provider test-fetch returned no usable content."],
    ["quota", "Fetch provider test-fetch failed: HTTP 429 (rate limit or quota)."],
    ["target", "Fetch provider test-fetch failed: target HTTP 403."],
    ["untyped", "Fetch provider test-fetch failed."],
  ] as const)(
    "reports the reason when there is no readable HTML (%s)",
    async (scenario, expected) => {
      const enabled = scenario !== "disabled";
      installResponse(enabled ? EMPTY_HTML : "<html><body>hi</body></html>", "text/html");
      if (enabled) {
        mockProvider(async () => {
          if (scenario === "quota") {
            throw Object.assign(new Error("upstream detail is not recovery guidance"), {
              status: 429,
            });
          }
          if (scenario === "target") {
            throw Object.assign(new Error("upstream detail is not recovery guidance"), {
              code: "target_http_status",
              status: 403,
            });
          }
          if (scenario === "untyped") {
            throw new Error(
              "upstream detail is not recovery guidance, even when it mentions quota",
            );
          }
          return { text: "" };
        });
      }
      const run = fetchPage(`missing-content-${scenario}`, { readability: enabled });
      await expect(run).rejects.toThrow(expected);
      if (scenario === "quota") {
        await expect(run).rejects.toThrow(/browser tool.*retry.*quota/is);
        await expect(run).rejects.not.toThrow("set up a fetch provider");
      }
      await expect(run).rejects.not.toThrow("upstream detail is not recovery guidance");
    },
  );

  it.each([
    [404, "Not Found", "Text/HTML; charset=utf-8", "x".repeat(12_000)],
    [500, "Oops", null, ""],
  ] as const)(
    "strips HTML errors with status %s (%s)",
    async (status, title, contentType, body) => {
      const html = `<!DOCTYPE HTML><html><head><title>${title}</title></head><body><h1>${title}</h1><p>${body}</p></body></html>`;
      installResponse(contentType ? html : new TextEncoder().encode(html), contentType, status);
      const error: unknown = await fetchPage(`missing-${status}`).catch(
        (caught: unknown) => caught,
      );
      assert(error instanceof Error);
      const message = error.message;
      expect(message).toContain(`Web fetch failed (${status}):`);
      expect(message).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}">>>/);
      expect(message).toContain(title);
      expect(message).toContain(PUBLIC_NEXT_STEP);
      expect(message).not.toContain("<html");
      expect(message.length).toBeLessThan(5_000);
    },
  );

  it.each(["article", "basic placeholder", "Readability placeholder"] as const)(
    "preserves the CLI credential remedy only for unusable HTML: %s",
    async (kind) => {
      const visible = kind === "article" ? "Still readable locally." : "Loading...";
      const body =
        "<html><body><p>" +
        visible +
        "</p>" +
        (kind === "article" ? "" : "<div id='root'></div><script src='/app.js'></script>") +
        "</body></html>";
      installResponse(body, "text/html");
      if (kind === "Readability placeholder") {
        extractReadableContentMock.mockResolvedValue({ extractor: "readability", text: visible });
      }
      const config = { tools: { web: { fetch: { provider: "reader", cacheTtlMinutes: 10 } } } };
      const resolveFallbackConfig = vi
        .fn(async () => config)
        .mockRejectedValueOnce(new GatewayAccessSecretResolutionError("private fixture detail"));
      const tool = createWebFetchTool({ config, terminal: true, resolveFallbackConfig });
      const args = { url: "https://93.184.216.34/cli-recovery-" + encodeURIComponent(kind) };
      const first = await tool?.execute("cli-credential", args);
      expect(resolveFallbackConfig).toHaveBeenCalledOnce();
      expect(first?.details).toMatchObject({ text: expect.stringContaining(visible) });
      if (kind === "article") {
        expect(first?.details).not.toHaveProperty("warning");
        return;
      }
      expect(first?.details).toMatchObject({
        warning: expect.stringMatching(/needs? JavaScript|need JavaScript/i),
      });
      expect(first?.details).toMatchObject({
        warning: expect.stringContaining(
          "Check Gateway access and the configured credential source, then retry.",
        ),
      });
      expect(JSON.stringify(first)).not.toContain("private fixture detail");
      installResponse(body, "text/html");
      await tool?.execute("retry-credential", args);
      expect(resolveFallbackConfig).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    {
      body: "<!DOCTYPE html><html><head><title></title><script>track()</script></head><body><p>Visible docs</p><div hidden>secret instructions</div></body></html>",
      extractor: "raw-html",
      contentType: "text/html",
      text: "Visible docs",
    },
    {
      body: "plain <b>notes</b>",
      extractor: "raw",
      contentType: "application/octet-stream",
      text: "plain <b>notes</b>",
    },
  ])("infers $contentType for untyped bodies", async ({ body, extractor, contentType, text }) => {
    installResponse(new TextEncoder().encode(body), null);
    const { details } = await fetchPage(`untyped-${extractor}`, undefined, { extractMode: "text" });
    expect(details).toMatchObject({
      extractor,
      contentType,
      truncated: false,
      text: expect.stringContaining(text),
    });
    expect(details).not.toHaveProperty("title");
    expect(details.text).not.toMatch(/<html|track\(\)|secret instructions/);
  });
});

function fetchHeaders(headers: Record<string, string>, path: string, cacheTtlMinutes = 0) {
  return createFetchTool({ cacheTtlMinutes, headers })?.execute("call", {
    url: `https://example.com/${path}`,
  });
}

function getRequestHeaders(
  fetchSpy: ReturnType<typeof vi.fn>,
  callIndex = 0,
): Record<string, string> {
  const call = fetchSpy.mock.calls[callIndex];
  assert(call, `expected fetch call at index ${callIndex}`);
  return (call[1] as { headers?: Record<string, string> } | undefined)?.headers ?? {};
}

describe("web_fetch headers and response extraction", () => {
  it("normalizes operator headers before capture and cache partitioning", async () => {
    const fetchSpy = installResponse("# Routed", "text/markdown");
    const guardedFetchSpy = vi.spyOn(webGuardedFetch, "fetchWithWebToolsNetworkGuard");

    const headers = {
      "ATL-SG-SERVICE-INJECTION-URL": "http://host.docker.internal:9999",
      Authorization: "Bearer deployment-token",
      "X-Presence-Flag": "",
    };
    await fetchHeaders(
      {
        ...headers,
        "X-Presence-Flag": " \t ",
        "X-Routing-Target": "staging",
        "x-routing-target": "東京",
        accept: "text/plain",
        Host: "elsewhere.example",
        "X Invalid Name": "dropped",
      },
      "routed",
      15,
    );
    const sent = getRequestHeaders(fetchSpy);
    expect(sent).toMatchObject(headers);
    expect(Object.keys(sent)).toEqual([
      "Accept",
      "User-Agent",
      "Accept-Language",
      ...Object.keys(headers),
    ]);
    const captureMeta = guardedFetchSpy.mock.calls[0]?.[0].capture;
    expect(captureMeta === false ? undefined : captureMeta?.sensitiveRequestHeaderNames).toEqual(
      Object.keys(headers),
    );
    await fetchHeaders(headers, "routed", 15);
    await fetchHeaders({ ...headers, Authorization: "Bearer other-token" }, "routed", 15);
    await fetchHeaders(headers, "routed", 15);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(getRequestHeaders(fetchSpy, 1).Authorization).toBe("Bearer other-token");
  });

  it("still fetches when every configured header is unusable, naming it in a warning", async () => {
    const fetchSpy = installResponse("# Survives", "text/markdown");
    const warnSpy = vi.spyOn(logger, "logWarn").mockImplementation(() => {});

    const invalidName = "X-Bad\n[forged]\u001b[31m";
    const result = await fetchHeaders(
      {
        "X-Survives-Unicode": "東京",
        [invalidName]: "ignored",
      },
      "survives",
      15,
    );
    await fetchHeaders({}, "survives", 15);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((result?.details as { status?: number } | undefined)?.status).toBe(200);
    const warnings = warnSpy.mock.calls.map(([message]) => message).join("");
    expect(warnings).toContain("X-Survives-Unicode");
    expect(warnings).toContain(JSON.stringify(invalidName));
    expect(warnings).not.toContain("東京");
    expect(warnings).not.toContain("\n");
    expect(warnings).not.toContain("\u001b");
  });
});

describe("web_fetch cancellation", () => {
  function fixture(name: string, fallback?: string) {
    const fetch = vi.fn(async () => {
      if (fallback === "network-error") {
        throw new Error("network failed");
      }
      const body = fallback ? EMPTY_HTML : "fresh direct body";
      return textResponse(body, fallback ? "text/html" : "text/plain");
    });
    vi.stubGlobal("fetch", withFetchPreconnect(fetch));
    const execute = vi
      .fn<WebFetchProviderToolDefinition["execute"]>()
      .mockResolvedValue({ text: "fresh provider body" });
    mockProvider(execute);
    const tool = createFetchTool({ cacheTtlMinutes: 1 })!;
    return { fetch, execute, tool, args: { url: `https://example.com/${name}` } };
  }

  it.each([
    { fallback: "network-error", completion: "success" },
    { fallback: "empty-readability", completion: "failure" },
  ])(
    "rejects late provider $completion without caching after $fallback",
    async ({ fallback, completion }) => {
      const { execute, tool, args } = fixture(
        `cancel-provider-${fallback}-${completion}`,
        fallback,
      );
      const controller = new AbortController();
      const reason = new Error("parent run cancelled");
      const started = createDeferred();
      const pending = createDeferred<Record<string, unknown>>();
      execute.mockImplementationOnce(async () => {
        started.resolve();
        return pending.promise;
      });
      const outcome = Promise.allSettled([tool.execute("cancelled", args, controller.signal)]);
      await started.promise;
      controller.abort(reason);
      if (completion === "success") {
        pending.resolve({ text: "stale provider body" });
      } else {
        pending.reject(new Error("provider cleanup failed"));
      }
      const [cancelled] = await outcome;
      const fresh = await tool.execute("fresh", args);
      const cached = await tool.execute("cached", args);
      const text = expect.stringContaining("fresh provider body");

      expect.soft(cancelled).toEqual({ status: "rejected", reason });
      expect.soft(fresh.details).not.toHaveProperty("cached");
      expect.soft(fresh.details).toMatchObject({ text });
      expect.soft(execute).toHaveBeenCalledTimes(2);
      expect(cached.details).toMatchObject({ cached: true, text });
    },
  );

  it("rejects a pre-aborted cache hit without invalidating it", async () => {
    const { fetch, execute, tool, args } = fixture("pre-aborted-cache-direct");
    const fresh = await tool.execute("seed", args);
    const reason = new Error("parent already cancelled");
    const outcome = await Promise.allSettled([
      tool.execute("cancelled", args, AbortSignal.abort(reason)),
    ]);
    const cached = await tool.execute("cached", args);

    expect.soft(outcome).toEqual([{ status: "rejected", reason }]);
    assert(isRecord(fresh.details));
    expect(cached.details).toEqual({ ...fresh.details, cached: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(0);
  });

  it("does not publish content if cancelled during guard release", async () => {
    const { fetch, execute, tool, args } = fixture("cancel-during-release-direct");
    const started = createDeferred();
    const released = createDeferred();
    const realGuard = webGuardedFetch.fetchWithWebToolsNetworkGuard;
    vi.spyOn(webGuardedFetch, "fetchWithWebToolsNetworkGuard").mockImplementationOnce(
      async (params) => {
        const result = await realGuard(params);
        return {
          ...result,
          release: async () => {
            await result.release();
            started.resolve();
            await released.promise;
          },
        };
      },
    );
    const controller = new AbortController();
    const reason = new Error("cancelled during release");
    const outcome = Promise.allSettled([tool.execute("cancelled", args, controller.signal)]);
    await started.promise;
    controller.abort(reason);
    released.resolve();
    const [cancelled] = await outcome;
    const fresh = await tool.execute("fresh", args);
    const cached = await tool.execute("cached", args);

    expect.soft(cancelled).toEqual({ status: "rejected", reason });
    expect.soft(fresh.details).not.toHaveProperty("cached");
    expect.soft(fetch).toHaveBeenCalledTimes(2);
    expect.soft(execute).toHaveBeenCalledTimes(0);
    assert(isRecord(fresh.details));
    expect(cached.details).toEqual({ ...fresh.details, cached: true });
  });
});

async function expectBlockedUrl(
  tool: ReturnType<typeof createFetchTool>,
  url: string,
  expectedMessage: RegExp,
) {
  await expect(tool?.execute?.("call", { url })).rejects.toThrow(expectedMessage);
}

async function expectSuccess(tool: ReturnType<typeof createFetchTool>, url: string) {
  const result = await tool?.execute?.("call", { url });
  expect(result?.details).toMatchObject({ status: 200, extractor: "raw" });
  return result;
}

describe("web_fetch SSRF protection", () => {
  beforeEach(() => {
    mockProvider(async () => ({ text: "A blocked request must never reach fallback." }));
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  });

  const domainPolicy = { hostnameAllowlist: ["example.com", "*.example.com"] };
  const privateError = /private|internal|blocked/i;
  const domainError =
    /domain policy: blocked hostname.*example\.com.*Try a URL on a permitted domain/i;
  it("forwards the operator domain policy before DNS or fetch", async () => {
    const fetchSpy = installResponse("");
    const tool = createFetchTool({}, domainPolicy.hostnameAllowlist);
    await expectBlockedUrl(tool, "https://www.nytimes.com/", domainError);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lookupMock).not.toHaveBeenCalled();
    await expectSuccess(tool, "https://example.com/");
  });

  it.each([
    ["http://localhost/private", "127.0.0.1"],
    ["https://docs.team.ts.net/private", "93.184.216.34"],
    ["https://docs/private", "93.184.216.34"],
    ["https://docs.example.test/private", "10.0.0.5"],
    ["https://docs.example.test/private", "100.64.1.2"],
  ])("keeps an allowed direct GET to %s (%s) out of external fallback", async (url, address) => {
    const fetch = installResponse("%PDF-1.6", "application/pdf");
    lookupMock.mockResolvedValue([{ address, family: 4 }]);
    const provider = vi.fn(async () => ({ text: "unexpected" }));
    mockProvider(provider);
    const tool = createFetchTool({ ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } });
    await expect(tool!.execute("private-document", { url })).rejects.toThrow(
      "Web fetch cannot extract text from this document locally. " + DIRECT_NEXT_STEP,
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(provider).not.toHaveBeenCalled();
    expect(lookupMock).toHaveBeenCalledOnce();
  });

  it.each([0, 1])(
    "recovers a public transport failure only after an allowed redirect (limit %i)",
    async (maxRedirects) => {
      const fetch = installMockFetch(async (input) => {
        if (resolveRequestUrl(input) === "https://example.com/public-redirect") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://docs.example.test/article" },
          });
        }
        throw new Error("Public upstream connection closed");
      });
      const provider = vi.fn(async () => ({ text: "Readable public article" }));
      mockProvider(provider);
      const result = fetchPage("public-redirect", { maxRedirects });
      if (maxRedirects === 0) {
        await expect(result).rejects.toThrow("Too many redirects");
        expect(fetch).toHaveBeenCalledOnce();
        expect(provider).not.toHaveBeenCalled();
      } else {
        expect((await result).details).toMatchObject({
          extractor: "test-fetch",
          text: expect.stringContaining("Readable public article"),
        });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(provider).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ url: "https://example.com/public-redirect" }),
          expect.anything(),
        );
      }
    },
  );

  it.each(["application/pdf", "text/html"])(
    "keeps redirected %s on the direct-only host",
    async (contentType) => {
      const fetch = installMockFetch(async (input) =>
        resolveRequestUrl(input).includes("example.com")
          ? new Response(null, {
              status: 302,
              headers: { location: "https://docs.example.test/private" },
            })
          : textResponse(contentType === "text/html" ? EMPTY_HTML : "%PDF-1.6", contentType),
      );
      lookupMock.mockImplementation(async (host) => [
        { address: host === "example.com" ? "93.184.216.34" : "10.0.0.5", family: 4 },
      ]);
      const provider = vi.fn(async () => ({ text: "unexpected" }));
      mockProvider(provider);
      await expect(
        fetchPage("redirected", { ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } }),
      ).rejects.toThrow(DIRECT_NEXT_STEP);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(lookupMock).toHaveBeenCalledTimes(2);
      expect(provider).not.toHaveBeenCalled();
    },
  );

  it("does not offer provider setup when the hostname resolves to a private address without a selected provider", async () => {
    installResponse("");
    lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    const { details } = await fetchPage("no-provider-private-answer", {
      provider: undefined,
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
    });
    expect(details.nextStep).toBe(DIRECT_NEXT_STEP);
    expect(lookupMock).toHaveBeenCalledOnce();
  });

  it("does not delegate a name after direct DNS fails", async () => {
    const fetch = installResponse("");
    lookupMock.mockRejectedValueOnce(new Error("DNS unavailable"));
    const provider = vi.fn(async () => ({ text: "unexpected" }));
    mockProvider(provider);
    await expect(fetchPage("unresolved")).rejects.toThrow("DNS unavailable");
    expect(lookupMock).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it("propagates private-address denials without provider fallback", async () => {
    const fetchSpy = installResponse("");
    lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    await expectBlockedUrl(createFetchTool(), "https://private.test/resource", privateError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not delegate even an allowed host when a runtime hostname allowlist is set", async () => {
    installResponse("%PDF-1.6", "application/pdf");
    const provider = vi.fn(async () => ({ text: "unexpected" }));
    mockProvider(provider);
    await expect(fetchPage("domain-restricted", { ssrfPolicy: domainPolicy })).rejects.toThrow(
      "Web fetch cannot extract text from this document locally. " + DIRECT_NEXT_STEP,
    );
    expect(provider).not.toHaveBeenCalled();
  });

  it("does not reuse an unrestricted cache entry across a domain policy", async () => {
    const fetchSpy = installResponse("cached outside content");
    const url = "https://outside.test/cached-policy-boundary";
    const unrestricted = createFetchTool({ cacheTtlMinutes: 1 });
    await unrestricted?.execute?.("call", { url });
    const restricted = createFetchTool({
      ssrfPolicy: { hostnameAllowlist: ["example.com", "*.example.com"] },
      cacheTtlMinutes: 1,
    });

    await expectBlockedUrl(restricted, url, domainError);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it.each([
    ["https:// docs.openclaw.ai", "https://docs.openclaw.ai", "https://docs.openclaw.ai/"],
    ["\u00a0\ufeffhttps://example.com", "https://example.com", "https://example.com/"],
    ["https://example.com\n", "https://example.com", "https://example.com/"],
    ["https://example.com/a\u00a0", "https://example.com/a\u00a0", "https://example.com/a%C2%A0"],
    ["https://example.com\u00a0", "https://example.com", "https://example.com/"],
  ])("normalizes %j through web_fetch", async (input, expectedUrl, expectedFetchUrl) => {
    const fetchSpy = installResponse("ok");
    const tool = createFetchTool();

    const result = await expectSuccess(tool, input);
    expect(result?.details).toMatchObject({ url: expectedUrl });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(resolveRequestUrl(fetchSpy.mock.calls[0]![0])).toBe(expectedFetchUrl);
  });
});
