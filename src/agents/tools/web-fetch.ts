import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { attachmentClassFromMime } from "@openclaw/media-core/attachment-classify";
import {
  detectMime,
  FILE_TYPE_SNIFF_MAX_BYTES,
  getFileExtension,
  mimeTypeFromFilePath,
} from "@openclaw/media-core/mime";
import {
  asPositiveFiniteNumber,
  resolveIntegerOption,
  resolveOptionalIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Type, type Static } from "typebox";
import { resolveControlUiSessionLinkBase } from "../../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import type { GuardedFetchResult } from "../../infra/net/fetch-guard.js";
import { normalizeHostname } from "../../infra/net/hostname.js";
import {
  resolvePinnedHostnameWithPolicy,
  SsrFBlockedError,
  type LookupFn,
  type SsrFPolicy,
} from "../../infra/net/ssrf.js";
import { logDebug, logWarn } from "../../logger.js";
import {
  UnsupportedGatewaySecretResolutionError,
  GatewayAccessSecretResolutionError,
} from "../../secrets/resolve-errors.js";
import {
  findActiveDegradedSecretOwner,
  isSecretOwnerAvailable,
  redactSecretDegradationReason,
  SecretSurfaceUnavailableError,
} from "../../secrets/runtime-degraded-state.js";
import { runtimeWebSecretOwnerId } from "../../secrets/runtime-web-secret-owner.js";
import type { RuntimeWebFetchMetadata } from "../../secrets/runtime-web-tools.types.js";
import {
  truncateSanitizedExternalContent,
  wrapExternalContent,
  wrapWebContent,
} from "../../security/external-content.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import { isRecord } from "../../utils.js";
import { buildTimeoutAbortSignal } from "../../utils/fetch-timeout.js";
import { extractReadableContent } from "../../web-fetch/content-extractors.runtime.js";
import { isDirectOnlyHostname } from "../../web-fetch/public-target.js";
import { resolveWebProviderConfig } from "../../web/provider-runtime-shared.js";
import type { SandboxFsBridge } from "../sandbox/fs-bridge.types.js";
import { stringEnum } from "../schema/string-enum.js";
import {
  writePrivateTempFile,
  type PrivateTempFileOptions,
} from "../sessions/tools/private-temp-file.js";
import { formatFullOutputFooter } from "../sessions/tools/tool-contracts.js";
import { setToolTerminalPresentation } from "../tool-terminal-presentation.js";
import type { AnyAgentTool } from "./common.js";
import {
  readPositiveIntegerParam,
  readToolStringParam,
  scheduleToolProgress,
  textResult,
} from "./common.js";
import {
  detectThinHtmlContent,
  formatThinContentWarning,
  isJsPlaceholderText,
} from "./web-fetch-thin-content.js";
import {
  extractBasicHtmlContent,
  htmlToMarkdown,
  markdownToText,
  truncateWebFetchText,
  sanitizeWebFetchUrl,
  type ExtractMode,
} from "./web-fetch-utils.js";
import {
  DEFAULT_CACHE_TTL_MINUTES,
  DEFAULT_TIMEOUT_SECONDS,
  normalizeCacheKey,
  readCache,
  readResponseBytes,
  readResponseText,
  resolveCacheTtlMs,
  resolveTimeoutSeconds,
  writeCache,
} from "./web-shared.js";
import type { CacheEntry } from "./web-shared.js";
import { resolveWebToolRuntimeContext } from "./web-tool-runtime-context.js";

const EXTRACT_MODES = ["markdown", "text"] as const;

const DEFAULT_FETCH_MAX_CHARS = 20_000;
const DEFAULT_FETCH_MAX_RESPONSE_BYTES = 750_000;
const FETCH_MAX_RESPONSE_BYTES_MIN = 32_000;
const FETCH_MAX_RESPONSE_BYTES_MAX = 10_000_000;
const DEFAULT_FETCH_MAX_REDIRECTS = 3;
const WEB_FETCH_PROGRESS_THRESHOLD_MS = 5_000;
const WEB_FETCH_PROGRESS_TEXT = "Fetching page content...";
const DEFAULT_ERROR_MAX_CHARS = 4_000;
const DEFAULT_ERROR_MAX_BYTES = 64_000;
const WEB_FETCH_SPILL_MAX_CHARS = 2_000_000;
const WEB_FETCH_FIELD_MAX_CHARS = 256;
const WEB_FETCH_METADATA_MAX_CHARS = 512;
const WEB_FETCH_RESULT_URL_MAX_CHARS = 2_048;
const DEFAULT_FETCH_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_2) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

const FETCH_CACHE = new Map<string, CacheEntry<Record<string, unknown>>>();

const FETCH_BLOCKED_HEADER_NAMES = new Set([
  "accept",
  "accept-language",
  "user-agent",
  "sec-fetch-mode",
  "connection",
  "content-length",
  "expect",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const WebFetchSchema = Type.Object({
  url: Type.String({ description: "HTTP(S) URL." }),
  extractMode: Type.Optional(
    stringEnum(EXTRACT_MODES, {
      description: "Extract as markdown/text.",
      default: "markdown",
    }),
  ),
  maxChars: Type.Optional(
    Type.Integer({
      description: "Max chars returned; truncates.",
      minimum: 100,
    }),
  ),
});

const WebFetchOutputSchema = Type.Object(
  {
    url: Type.String(),
    finalUrl: Type.String(),
    status: Type.Integer({ minimum: 0 }),
    contentType: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    extractMode: stringEnum(EXTRACT_MODES),
    extractor: Type.String(),
    externalContent: Type.Object(
      {
        untrusted: Type.Literal(true),
        source: Type.Literal("web_fetch"),
        wrapped: Type.Literal(true),
        provider: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    truncated: Type.Boolean(),
    length: Type.Integer({ minimum: 0 }),
    rawLength: Type.Integer({ minimum: 0 }),
    spill: Type.Optional(
      Type.Object(
        {
          path: Type.String(),
          chars: Type.Integer({ minimum: 0 }),
          truncated: Type.Optional(Type.Literal(true)),
        },
        { additionalProperties: false },
      ),
    ),
    fetchedAt: Type.String(),
    tookMs: Type.Integer({ minimum: 0 }),
    text: Type.String(),
    warning: Type.Optional(Type.String()),
    nextStep: Type.Optional(Type.String()),
    cached: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);

type WebFetchConfig = NonNullable<NonNullable<OpenClawConfig["tools"]>["web"]>["fetch"];
const loadMediaFetch = createLazyPromise(() => import("../../media/fetch.js"));
const loadWebFetchRuntime = createLazyPromise(() => import("../../web-fetch/runtime.js"));
const loadWebGuardedFetch = createLazyPromise(() => import("./web-guarded-fetch.js"));

function resolveFetchConfig(cfg?: OpenClawConfig): WebFetchConfig {
  return resolveWebProviderConfig(cfg, "fetch") as NonNullable<WebFetchConfig> | undefined;
}

function resolveFetchHeaders(fetch?: WebFetchConfig): Record<string, string> | undefined {
  const configured = fetch?.headers;
  if (!configured) {
    return undefined;
  }
  const resolved = new Map<string, { name: string; value: string }>();
  for (const [rawName, rawValue] of Object.entries(configured)) {
    const name = rawName.trim();
    const lowerName = name.toLowerCase();
    const prior = resolved.get(lowerName);
    if (prior) {
      resolved.delete(lowerName);
      logWarn(
        `[web-fetch] dropped case-colliding tools.web.fetch.headers entry: ${JSON.stringify(prior.name)}`,
      );
    }
    let value: string;
    try {
      value = new Headers([[name, rawValue]]).get(name) ?? "";
    } catch {
      logWarn(
        `[web-fetch] dropped tools.web.fetch.headers entry a request cannot carry: ${JSON.stringify(rawName)}`,
      );
      continue;
    }
    if (FETCH_BLOCKED_HEADER_NAMES.has(lowerName)) {
      logWarn(`[web-fetch] dropped reserved or framing tools.web.fetch.headers entry: ${name}`);
      continue;
    }
    resolved.set(lowerName, { name, value });
  }
  const entries = [...resolved.values()]
    .map(({ name, value }) => [name, value] as const)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function webFetchFailure(error: unknown): { hint: string; limited?: true } {
  if (!isRecord(error)) {
    return { hint: "" };
  }
  const status = error.status ?? error.statusCode;
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599 ||
    (status >= 200 && status < 300)
  ) {
    return error.code === "insufficient_quota" || error.code === "rate_limit_exceeded"
      ? { hint: ": rate limit or quota", limited: true }
      : { hint: "" };
  }
  if (error.code === "target_http_status") {
    return { hint: `: target HTTP ${status}` };
  }
  return status === 429
    ? { hint: ": HTTP 429 (rate limit or quota)", limited: true }
    : { hint: `: HTTP ${status}` };
}

type FetchRecovery = "direct" | "setup" | "credential" | "limit";

function unreadablePageNextStep(
  config: OpenClawConfig | undefined,
  recovery: FetchRecovery,
  terminal: boolean,
): string {
  if (terminal) {
    const action = "Open the document or page in your browser.";
    if (recovery === "limit") {
      return action + " Retry later or check the selected fetch provider's quota.";
    }
    if (recovery === "credential") {
      return (
        action + " Repair the selected fetch provider's credential and run openclaw secrets reload."
      );
    }
    if (recovery === "setup") {
      return action + " To set up a fetch provider, open Plugins, Web category.";
    }
    return action;
  }
  const action =
    "If the browser tool is available this turn, use it to open the page first. If it is unavailable or cannot read the page, tell the user the page could not be read";
  if (recovery === "limit") {
    return action + "; ask them to retry later or check the selected fetch provider's quota.";
  }
  if (recovery === "credential") {
    return (
      action +
      "; ask them to repair the selected fetch provider's credential and run openclaw secrets reload."
    );
  }
  if (recovery === "direct") {
    return action + ".";
  }
  const base = resolveControlUiSessionLinkBase(config);
  const location = base
    ? `Plugins, Web category (${base}/plugins?category=web)`
    : "Plugins, Web category";
  return `${action} and they can set up a fetch provider in ${location}.`;
}

function looksLikeHtml(value: string): boolean {
  const head = normalizeLowercaseStringOrEmpty(value.trimStart().slice(0, 256));
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

const WEB_FETCH_WRAPPER_WITH_WARNING_OVERHEAD = wrapWebContent("", "web_fetch").length;
const WEB_FETCH_WRAPPER_NO_WARNING_OVERHEAD = wrapExternalContent("", {
  source: "web_fetch",
  includeWarning: false,
}).length;

function formatTerminalWebFetchOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  return URL.parse(value)?.origin;
}

function formatWebFetchTerminalPresentation(result: unknown): { text: string } | undefined {
  if (!isRecord(result) || !isRecord(result.details)) {
    return undefined;
  }
  const details = result.details;
  const origin =
    formatTerminalWebFetchOrigin(details.finalUrl) ?? formatTerminalWebFetchOrigin(details.url);
  const status = typeof details.status === "number" ? details.status : undefined;
  if (!origin || status === undefined) {
    return undefined;
  }
  const lines = [`Web fetch completed.`, `Origin: ${origin}`, `Status: ${status}`];
  if (typeof details.contentType === "string" && details.contentType.trim()) {
    lines.push(`Content type: ${details.contentType.trim()}`);
  }
  if (typeof details.rawLength === "number" && Number.isFinite(details.rawLength)) {
    lines.push(`Content length: ${Math.max(0, Math.floor(details.rawLength))} characters`);
  }
  if (details.truncated === true) {
    lines.push("Truncated: yes");
  }
  return { text: lines.join("\n") };
}

function wrapWebFetchContent(value: string, maxChars: number): WebFetchWrappedContent {
  if (maxChars <= 0) {
    return { text: "", truncated: true, rawLength: value.length, length: 0 };
  }
  const includeWarning =
    maxChars >=
    WEB_FETCH_WRAPPER_WITH_WARNING_OVERHEAD +
      Math.min(value.length, WEB_FETCH_WRAPPER_WITH_WARNING_OVERHEAD);
  const wrapperOverhead = includeWarning
    ? WEB_FETCH_WRAPPER_WITH_WARNING_OVERHEAD
    : WEB_FETCH_WRAPPER_NO_WARNING_OVERHEAD;
  const maxInner = Math.max(0, maxChars - wrapperOverhead);
  const truncated = truncateSanitizedExternalContent(value, maxInner);
  const wrapped = truncateWebFetchText(
    wrapExternalContent(truncated.text, { source: "web_fetch", includeWarning }),
    maxChars,
  );

  return {
    text: wrapped.text,
    truncated: truncated.truncated || wrapped.truncated,
    rawLength: value.length,
    length: wrapped.text.length,
  };
}

type WebFetchWrappedContent = Pick<
  Static<typeof WebFetchOutputSchema>,
  "text" | "truncated" | "rawLength" | "length" | "spill"
>;

function normalizeContentType(value: string | null | undefined): string | undefined {
  return value?.split(";", 1)[0]?.trim().toLowerCase() || undefined;
}

function normalizeProviderFinalUrl(value: unknown): string | undefined {
  const trimmed = normalizeOptionalString(value);
  if (!trimmed || containsAsciiControlCharacter(trimmed) || trimmed.includes(" ")) {
    return undefined;
  }
  const url = URL.parse(trimmed);
  return url && (url.protocol === "http:" || url.protocol === "https:")
    ? url.toString()
    : undefined;
}

function throwIfFetchAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
}

async function buildWebFetchPayload(params: {
  providerId?: string;
  payload: unknown;
  requestedUrl: string;
  extractMode: ExtractMode;
  maxChars: number;
  tookMs: number;
  output: PrivateTempFileOptions;
}): Promise<Record<string, unknown>> {
  const payload = isRecord(params.payload) ? params.payload : {};
  let metadataTruncated = false;
  const boundProtocolField = (value: string, limit: number): string => {
    const bounded = truncateWebFetchText(value, limit);
    metadataTruncated ||= bounded.truncated;
    return Buffer.from(bounded.text, "utf16le").toString("utf16le");
  };
  let remainingMetadataChars = Math.min(
    WEB_FETCH_METADATA_MAX_CHARS,
    Math.floor(params.maxChars / 2),
  );
  const wrapMetadata = (value: unknown): string | undefined => {
    if (typeof value !== "string" || !value) {
      return undefined;
    }
    const maxInner = Math.max(0, remainingMetadataChars - WEB_FETCH_WRAPPER_NO_WARNING_OVERHEAD);
    const bounded = truncateSanitizedExternalContent(
      value,
      Math.min(WEB_FETCH_FIELD_MAX_CHARS, maxInner),
    );
    metadataTruncated ||= bounded.truncated;
    if (!bounded.text) {
      return undefined;
    }
    const wrapped = wrapExternalContent(bounded.text, {
      source: "web_fetch",
      includeWarning: false,
    });
    remainingMetadataChars -= wrapped.length;
    return wrapped;
  };
  const warning = wrapMetadata(payload.warning);
  const title = wrapMetadata(payload.title);
  const bodyMaxChars = params.maxChars - (title?.length ?? 0) - (warning?.length ?? 0);
  const rawText = typeof payload.text === "string" ? payload.text : "";
  const initialWrapped = wrapWebFetchContent(rawText, bodyMaxChars);
  const spillSourceTruncated = payload.truncated === true;
  const spillOutput = params.output;
  const spillWebFetchContent = async (): Promise<WebFetchWrappedContent> => {
    if (!initialWrapped.truncated) {
      return spillSourceTruncated ? { ...initialWrapped, truncated: true } : initialWrapped;
    }
    const content = truncateUtf16Safe(rawText, WEB_FETCH_SPILL_MAX_CHARS);
    const spillChars = content.length;
    let spillPath: string;
    try {
      spillPath = await writePrivateTempFile(
        "openclaw-web-fetch",
        wrapWebContent(content, "web_fetch"),
        spillOutput,
      );
    } catch (error) {
      throwIfFetchAborted(spillOutput.signal);
      if (!spillOutput.sandbox) {
        throw error;
      }
      const notice = "\n\n[Full output unavailable in sandbox.]";
      const visible = wrapWebFetchContent(rawText, bodyMaxChars - notice.length);
      const text = `${visible.text}${notice}`;
      return { ...visible, truncated: true, text, length: text.length };
    }
    const spillCapped = rawText.length > WEB_FETCH_SPILL_MAX_CHARS;
    const isSpillTruncated = spillSourceTruncated || spillCapped;
    const spillNote = spillSourceTruncated
      ? " Spilled available content from truncated response."
      : spillCapped
        ? ` Spilled first ${spillChars} chars.`
        : "";
    const fullOutputFooter = formatFullOutputFooter(spillPath);
    const footer = `\n\n[Showing truncated web_fetch content. ${fullOutputFooter}.${spillNote}]`;
    const compactFooter = `[${fullOutputFooter}]`;
    let visible = initialWrapped;
    let text = initialWrapped.text;
    if (footer.length <= bodyMaxChars) {
      visible = wrapWebFetchContent(rawText, bodyMaxChars - footer.length);
      text = `${visible.text}${footer}`;
    } else if (compactFooter.length <= bodyMaxChars) {
      visible = { ...initialWrapped, text: "", length: 0 };
      text = compactFooter;
    }
    return {
      ...visible,
      truncated: true,
      text,
      length: text.length,
      spill: {
        path: spillPath,
        chars: spillChars,
        ...(isSpillTruncated ? { truncated: true } : {}),
      },
    };
  };
  const wrapped = await spillWebFetchContent();
  const providerRawLength =
    resolveOptionalIntegerOption(payload.rawLength, { min: 0 }) ?? wrapped.rawLength;
  const url = params.requestedUrl;
  const resolvedFinalUrl = normalizeProviderFinalUrl(payload.finalUrl) ?? url;
  const oversizedFinalUrl =
    resolvedFinalUrl !== url && resolvedFinalUrl.length > WEB_FETCH_RESULT_URL_MAX_CHARS;
  const finalUrl = oversizedFinalUrl ? url : resolvedFinalUrl;
  metadataTruncated ||= oversizedFinalUrl;
  const status = resolveIntegerOption(payload.status, 200, { min: 0 });
  const contentType =
    typeof payload.contentType === "string" ? normalizeContentType(payload.contentType) : undefined;
  const extractor =
    typeof payload.extractor === "string" && payload.extractor.trim()
      ? payload.extractor
      : (params.providerId ?? "raw");
  const boundedContentType = contentType ? boundProtocolField(contentType, 256) : undefined;
  const boundedExtractor = boundProtocolField(extractor, 128);
  const fetchedAt = boundProtocolField(
    typeof payload.fetchedAt === "string" && payload.fetchedAt
      ? payload.fetchedAt
      : new Date().toISOString(),
    64,
  );

  return {
    url,
    finalUrl,
    ...(boundedContentType ? { contentType: boundedContentType } : {}),
    status,
    ...(title ? { title } : {}),
    extractMode: params.extractMode,
    extractor: boundedExtractor,
    externalContent: {
      untrusted: true,
      source: "web_fetch",
      wrapped: true,
      ...(params.providerId ? { provider: params.providerId } : {}),
    },
    truncated: wrapped.truncated || metadataTruncated,
    length: wrapped.length,
    rawLength: providerRawLength,
    ...(wrapped.spill ? { spill: wrapped.spill } : {}),
    fetchedAt,
    tookMs: resolveOptionalIntegerOption(payload.tookMs, { min: 0 }) ?? params.tookMs,
    text: wrapped.text,
    ...(warning ? { warning } : {}),
  };
}

export function createWebFetchTool(options?: {
  config?: OpenClawConfig;
  resolveFallbackConfig?: (providerId: string) => Promise<OpenClawConfig>;
  terminal?: boolean;
  sandboxed?: boolean;
  sandboxRoot?: string;
  sandboxFsBridge?: SandboxFsBridge;
  agentSessionKey?: string;
  spillOwner?: PrivateTempFileOptions["owner"];
  runtimeWebFetch?: RuntimeWebFetchMetadata;
  lateBindRuntimeConfig?: boolean;
  lookupFn?: LookupFn;
  hostnameAllowlistRef?: { value?: string[] };
}): AnyAgentTool | null {
  const fetch = resolveFetchConfig(options?.config);
  if (fetch?.enabled === false) {
    return null;
  }
  const cacheScope = options?.sandboxed
    ? sha256Hex(JSON.stringify([options.agentSessionKey ?? randomUUID(), options.sandboxRoot]))
    : options?.spillOwner
      ? sha256Hex(JSON.stringify([options.spillOwner.agentId, options.spillOwner.sessionId]))
      : undefined;
  const tool: AnyAgentTool = {
    label: "Web Fetch",
    name: "web_fetch",
    resultContentSource: "network",
    description: "Fetch URL; extract readable markdown/text. Lightweight; no browser automation.",
    parameters: WebFetchSchema,
    outputSchema: WebFetchOutputSchema,
    execute: async (_toolCallId, args, signal, onUpdate) => {
      const { config, runtimeMetadata: runtimeWebFetch } = resolveWebToolRuntimeContext({
        kind: "fetch",
        config: options?.config,
        lateBindRuntimeConfig: options?.lateBindRuntimeConfig,
        runtimeMetadata: options?.runtimeWebFetch,
      });
      const executionFetch = resolveFetchConfig(config);
      if (executionFetch?.enabled === false) {
        throw new Error("web_fetch is disabled.");
      }
      const explicitProvider = normalizeOptionalLowercaseString(executionFetch?.provider);
      const readabilityEnabled = executionFetch?.readability !== false;
      const userAgent =
        (typeof executionFetch?.userAgent === "string" && executionFetch.userAgent) ||
        DEFAULT_FETCH_USER_AGENT;
      const maxResponseBytes = resolveIntegerOption(
        asPositiveFiniteNumber(executionFetch?.maxResponseBytes),
        DEFAULT_FETCH_MAX_RESPONSE_BYTES,
        { min: FETCH_MAX_RESPONSE_BYTES_MIN, max: FETCH_MAX_RESPONSE_BYTES_MAX },
      );
      const params = args as Record<string, unknown>;
      const url = sanitizeWebFetchUrl(
        readToolStringParam(params, "url", { required: true, trim: false }),
      );
      const extractMode =
        readToolStringParam(params, "extractMode") === "text" ? "text" : "markdown";
      const maxChars = readPositiveIntegerParam(params, "maxChars");
      const maxCharsCap = resolveIntegerOption(
        executionFetch?.maxCharsCap,
        DEFAULT_FETCH_MAX_CHARS,
        { min: 100 },
      );
      const hostnameAllowlist = options?.hostnameAllowlistRef?.value;
      const clearProgressTimer = scheduleToolProgress(
        onUpdate,
        { text: WEB_FETCH_PROGRESS_TEXT, id: "web_fetch:fetching" },
        WEB_FETCH_PROGRESS_THRESHOLD_MS,
        { signal },
      );
      try {
        const fetchMaxChars = resolveIntegerOption(
          maxChars ?? executionFetch?.maxChars,
          DEFAULT_FETCH_MAX_CHARS,
          { min: 100, max: maxCharsCap },
        );
        const maxRedirects = resolveIntegerOption(
          executionFetch?.maxRedirects,
          DEFAULT_FETCH_MAX_REDIRECTS,
          { min: 0 },
        );
        const timeoutSeconds = resolveTimeoutSeconds(
          executionFetch?.timeoutSeconds,
          DEFAULT_TIMEOUT_SECONDS,
        );
        const cacheTtlMs = resolveCacheTtlMs(
          executionFetch?.cacheTtlMinutes,
          DEFAULT_CACHE_TTL_MINUTES,
        );
        const headers = resolveFetchHeaders(executionFetch);
        const useTrustedEnvProxy = executionFetch?.useTrustedEnvProxy === true;
        const ssrfPolicy: SsrFPolicy | undefined = hostnameAllowlist?.length
          ? { ...executionFetch?.ssrfPolicy, hostnameAllowlist }
          : executionFetch?.ssrfPolicy;
        const lookupFn = options?.lookupFn;
        const fetchOutput: PrivateTempFileOptions = {
          ...(options?.sandboxed
            ? { sandbox: { root: options.sandboxRoot, bridge: options.sandboxFsBridge } }
            : { owner: options?.spillOwner }),
          signal,
        };
        let deferredCredentialError: Error | undefined;
        const fetchWebPayload = async (requested: URL): Promise<Record<string, unknown>> => {
          const start = Date.now();
          const domainPolicy =
            ssrfPolicy?.blockedHostnames?.length || ssrfPolicy?.hostnameAllowlist?.length;
          const resolveDns: LookupFn = lookupFn ?? lookup;
          const directAnswers = new Map<string, ReturnType<LookupFn>[]>();
          const attemptedHosts = new Set<string>();
          let attemptedCredentialedUrl = false;
          let receivedResponse = false;
          const directLookup: LookupFn | undefined = !domainPolicy
            ? (host, opts) => {
                const answers = resolveDns(host, opts);
                const previous = directAnswers.get(host);
                if (previous) {
                  previous.push(answers);
                } else {
                  directAnswers.set(host, [answers]);
                }
                return answers;
              }
            : lookupFn;
          let finalUrl = url;
          let unavailableFallbackHint = "";
          let recovery: FetchRecovery = "direct";
          const nextStep = () =>
            unreadablePageNextStep(config, recovery, options?.terminal === true);
          async function fetchProviderPayload(
            urlToFetch: string,
            accept?: (providerText: string) => boolean,
          ): Promise<Record<string, unknown> | null> {
            const final = new URL(finalUrl);
            const hosts = new Set([
              ...directAnswers.keys(),
              ...attemptedHosts,
              normalizeHostname(requested.hostname),
              normalizeHostname(final.hostname),
            ]);
            if (
              domainPolicy ||
              attemptedCredentialedUrl ||
              requested.username ||
              requested.password ||
              final.username ||
              final.password ||
              [...hosts].some((host) => isDirectOnlyHostname(host, ssrfPolicy))
            ) {
              return null;
            }
            async function hasPublicTargets(allowNewLookup: boolean): Promise<boolean> {
              if (!allowNewLookup && [...hosts].some((host) => !directAnswers.has(host))) {
                return false;
              }
              const deadline = buildTimeoutAbortSignal({
                signal,
                timeoutMs: timeoutSeconds * 1000,
              });
              try {
                for (const host of hosts) {
                  const { addresses } = await resolvePinnedHostnameWithPolicy(host, {
                    lookupFn: async (name, opts) => {
                      const answers = directAnswers.get(name);
                      return answers ? (await Promise.all(answers)).flat() : resolveDns(name, opts);
                    },
                    signal: deadline.signal,
                  });
                  if (!addresses.every((address) => isIP(address))) {
                    return false;
                  }
                }
                return true;
              } catch {
                throwIfFetchAborted(signal);
                return false;
              } finally {
                deadline.cleanup();
              }
            }
            const tookMs = Date.now() - start;
            if (explicitProvider) {
              const owner = findActiveDegradedSecretOwner(
                "capability",
                runtimeWebSecretOwnerId("fetch", explicitProvider),
              );
              if (owner) {
                const reason = redactSecretDegradationReason(owner.reason);
                if (await hasPublicTargets(false)) {
                  recovery = "credential";
                  unavailableFallbackHint = ` Fetch provider ${explicitProvider} credential is unavailable (${reason}).`;
                }
                const error = new SecretSurfaceUnavailableError({ ...owner, reason });
                error.message += `\n${nextStep()}`;
                throw error;
              }
            }
            const { resolveWebFetchDefinition } = await loadWebFetchRuntime();
            const resolveFallbackConfig = options?.resolveFallbackConfig;
            let providerFallback =
              explicitProvider && resolveFallbackConfig
                ? null
                : resolveWebFetchDefinition({ config, runtimeWebFetch });
            throwIfFetchAborted(signal);
            if (
              !(await hasPublicTargets(
                Boolean(explicitProvider && (resolveFallbackConfig || providerFallback)),
              ))
            ) {
              return null;
            }
            if (explicitProvider && resolveFallbackConfig) {
              const prepared = await resolveFallbackConfig(explicitProvider).catch(
                (error: unknown) => {
                  throwIfFetchAborted(signal);
                  const action =
                    error instanceof GatewayAccessSecretResolutionError
                      ? "Check Gateway access and the configured credential source, then retry."
                      : error instanceof UnsupportedGatewaySecretResolutionError
                        ? "Update the Gateway or rerun this command where the credential can be resolved locally."
                        : "Repair the selected provider's credential and run openclaw secrets reload.";
                  const remedy = `Fetch provider ${explicitProvider} credential could not be resolved. ${action}`;
                  unavailableFallbackHint = ` ${remedy}`;
                  deferredCredentialError =
                    options?.terminal &&
                    (error instanceof GatewayAccessSecretResolutionError ||
                      error instanceof UnsupportedGatewaySecretResolutionError)
                      ? error
                      : new Error(remedy);
                  throw deferredCredentialError;
                },
              );
              throwIfFetchAborted(signal);
              providerFallback = resolveWebFetchDefinition({
                config: prepared,
                runtimeWebFetch,
              });
            }
            if (!explicitProvider || !providerFallback) {
              recovery = "setup";
              unavailableFallbackHint = explicitProvider
                ? ` Fetch provider ${explicitProvider} is unavailable.`
                : "";
              return null;
            }
            let rawPayload: unknown;
            try {
              rawPayload = await providerFallback.definition.execute(
                { url: urlToFetch, extractMode, maxChars: fetchMaxChars },
                { signal, sourceMaxChars: Math.max(fetchMaxChars, WEB_FETCH_SPILL_MAX_CHARS) },
              );
            } catch (error) {
              throwIfFetchAborted(signal);
              const failure = webFetchFailure(error);
              if (failure.limited) {
                recovery = "limit";
              }
              unavailableFallbackHint = ` Fetch provider ${explicitProvider} failed${failure.hint}.`;
              throw new Error(
                `Fetch provider ${explicitProvider} failed: ${error instanceof Error ? error.message : String(error)}\n${nextStep()}`,
                { cause: error },
              );
            }
            throwIfFetchAborted(signal);
            const providerText = isRecord(rawPayload) ? rawPayload.text : undefined;
            if (
              typeof providerText !== "string" ||
              !providerText.trim() ||
              (accept && !accept(providerText))
            ) {
              unavailableFallbackHint = ` Fetch provider ${explicitProvider} returned no usable content.`;
              return null;
            }
            const reportedFinalUrl = URL.parse(
              normalizeProviderFinalUrl(isRecord(rawPayload) ? rawPayload.finalUrl : undefined) ??
                "",
            );
            if (
              reportedFinalUrl &&
              isDirectOnlyHostname(normalizeHostname(reportedFinalUrl.hostname), ssrfPolicy)
            ) {
              recovery = "direct";
              unavailableFallbackHint = "";
              throw new SsrFBlockedError(
                "Fetch provider returned a private/internal/special-use final URL.",
              );
            }
            return await buildWebFetchPayload({
              providerId: providerFallback.provider.id,
              payload: rawPayload,
              requestedUrl: url,
              extractMode,
              maxChars: fetchMaxChars,
              tookMs,
              output: fetchOutput,
            });
          }

          let directFetch: GuardedFetchResult;
          try {
            const { fetchWithWebToolsNetworkGuard } = await loadWebGuardedFetch();
            directFetch = await fetchWithWebToolsNetworkGuard({
              url,
              maxRedirects,
              timeoutSeconds,
              signal,
              lookupFn: directLookup,
              onRequest: (requestUrl) => {
                const hop = new URL(requestUrl);
                attemptedHosts.add(normalizeHostname(hop.hostname));
                attemptedCredentialedUrl ||= Boolean(hop.username || hop.password);
                receivedResponse = false;
              },
              onResponse: () => {
                receivedResponse = true;
              },
              useEnvProxy: useTrustedEnvProxy,
              policy: ssrfPolicy,
              capture: headers ? { sensitiveRequestHeaderNames: Object.keys(headers) } : undefined,
              init: {
                headers: {
                  Accept: "text/markdown, text/html;q=0.9, */*;q=0.1",
                  "User-Agent": userAgent,
                  "Accept-Language": "en-US,en;q=0.9",
                  ...headers,
                },
              },
            });
            finalUrl = directFetch.finalUrl;
          } catch (error) {
            if (error instanceof SsrFBlockedError || signal?.aborted || receivedResponse) {
              throw error;
            }
            const payload = await fetchProviderPayload(finalUrl);
            if (payload) {
              return payload;
            }
            throw new Error(
              `${error instanceof Error ? error.message : String(error)}\n${nextStep()}`,
              { cause: error },
            );
          }

          const { response: res, release, signal: extractionSignal = signal } = directFetch;
          try {
            if (!res.ok) {
              throwIfFetchAborted(signal);
              const payload = await fetchProviderPayload(url);
              if (payload) {
                return payload;
              }
              const rawDetailResult = await readResponseText(res, {
                maxBytes: DEFAULT_ERROR_MAX_BYTES,
              });
              throwIfFetchAborted(signal);
              let detail = rawDetailResult.text;
              const contentType = res.headers.get("content-type");
              if (detail) {
                let errorText = detail;
                const contentTypeLower = normalizeOptionalLowercaseString(contentType);
                if (contentTypeLower?.includes("text/html") || looksLikeHtml(detail)) {
                  const rendered = htmlToMarkdown(detail, { extractMode: "text" });
                  errorText = rendered.title
                    ? `${rendered.title}\n${rendered.text}`
                    : rendered.text;
                }
                detail = truncateWebFetchText(errorText.trim(), DEFAULT_ERROR_MAX_CHARS).text;
              }
              const guidance = nextStep();
              const wrappedDetail = wrapWebFetchContent(
                detail || res.statusText,
                DEFAULT_ERROR_MAX_CHARS - unavailableFallbackHint.length - guidance.length - 1,
              );
              throw new Error(
                `Web fetch failed (${res.status}): ${wrappedDetail.text}${unavailableFallbackHint} ${guidance}`,
              );
            }

            const contentType = normalizeContentType(res.headers.get("content-type"));
            const directResult = (fields: Record<string, unknown>) =>
              buildWebFetchPayload({
                payload: { ...fields, finalUrl, status: res.status },
                requestedUrl: url,
                extractMode,
                maxChars: fetchMaxChars,
                tookMs: Date.now() - start,
                output: fetchOutput,
              });
            if (res.status === 204 || res.status === 205) {
              throwIfFetchAborted(signal);
              return await directResult({
                contentType: contentType ?? "application/octet-stream",
                text: "",
              });
            }
            let resolvedMime = contentType;
            if (!contentType || contentType === "application/octet-stream") {
              const disposition = res.headers.get("content-disposition");
              const fileName = disposition
                ? (await loadMediaFetch()).parseContentDispositionFileName(disposition)
                : undefined;
              const fileHint = [fileName, finalUrl, url].find((path) => getFileExtension(path));
              resolvedMime = mimeTypeFromFilePath(fileHint);
              if (!resolvedMime) {
                const prefix = await readResponseBytes(res.clone(), {
                  maxBytes: Math.min(maxResponseBytes, FILE_TYPE_SNIFF_MAX_BYTES),
                });
                throwIfFetchAborted(signal);
                resolvedMime = await detectMime({ buffer: Buffer.from(prefix.bytes) });
              }
            } else if (contentType === "application/vnd.ms-excel") {
              const { text } = await readResponseText(res.clone(), { maxBytes: 512 });
              if (!containsAsciiControlCharacter(text.replace(/[\t\r\n]/g, ""))) {
                resolvedMime = undefined;
              }
            }
            if (attachmentClassFromMime(resolvedMime) === "document") {
              const payload = await fetchProviderPayload(url);
              if (payload) {
                return payload;
              }
              throw new Error(
                `Web fetch cannot extract text from this document locally.${unavailableFallbackHint} ${nextStep()}`,
              );
            }

            const bodyResult = await readResponseText(res, { maxBytes: maxResponseBytes });
            throwIfFetchAborted(signal);
            const body = bodyResult.text;
            const normalizedContentType =
              contentType ?? (looksLikeHtml(body) ? "text/html" : "application/octet-stream");
            const responseTruncatedWarning = bodyResult.truncated
              ? `Response body incomplete after ${bodyResult.bytesRead} bytes.`
              : undefined;

            let title: string | undefined;
            let extractor = "raw";
            let text = body;
            let extractionWarning: string | undefined;
            if (normalizedContentType === "text/markdown") {
              extractor = "cf-markdown";
              if (extractMode === "text") {
                text = markdownToText(body);
              }
            } else if (
              ["text/html", "application/xhtml+xml"].includes(normalizedContentType) &&
              (!headers || body.trim())
            ) {
              if (!readabilityEnabled) {
                const payload = await fetchProviderPayload(finalUrl);
                if (payload) {
                  return payload;
                }
                throw new Error(
                  `Web fetch extraction failed: Readability disabled.${unavailableFallbackHint} ${nextStep()}`,
                );
              }
              let extracted = await extractReadableContent({
                html: body,
                url: finalUrl,
                extractMode,
                config,
                signal: extractionSignal,
              });
              if (!extracted?.text.trim()) {
                let payload: Record<string, unknown> | null = null;
                try {
                  payload = await fetchProviderPayload(finalUrl);
                } catch {
                  throwIfFetchAborted(signal);
                }
                if (payload) {
                  return payload;
                }
                const basic = await extractBasicHtmlContent({
                  html: body,
                  extractMode,
                });
                if (!basic?.text) {
                  if (deferredCredentialError) {
                    throw deferredCredentialError;
                  }
                  throw new Error(
                    `Web fetch extraction failed: Readability and basic HTML cleanup returned no content.${unavailableFallbackHint} ${nextStep()}`,
                  );
                }
                extracted = { ...basic, extractor: "raw-html" };
                const reason = detectThinHtmlContent({ html: body, text: basic.text });
                if (reason) {
                  extractionWarning = formatThinContentWarning(reason, unavailableFallbackHint);
                }
              } else {
                const thinReason = detectThinHtmlContent({ html: body, text: extracted.text });
                if (thinReason) {
                  const extractedChars = extracted.text.trim().length;
                  let payload: Record<string, unknown> | null = null;
                  if (!headers) {
                    try {
                      payload = await fetchProviderPayload(
                        finalUrl,
                        (providerText) =>
                          providerText.trim().length > extractedChars &&
                          !isJsPlaceholderText(providerText),
                      );
                    } catch {
                      throwIfFetchAborted(signal);
                    }
                  }
                  logDebug(
                    `[web-fetch] thin page content (${thinReason}, ${extractedChars} chars); ` +
                      (payload ? "using provider result" : "keeping direct result"),
                  );
                  if (payload) {
                    return payload;
                  }
                  extractionWarning = formatThinContentWarning(thinReason, unavailableFallbackHint);
                }
              }
              ({ text, title, extractor } = extracted);
            } else if (
              normalizedContentType === "application/json" ||
              normalizedContentType.endsWith("+json")
            ) {
              try {
                text = JSON.stringify(
                  JSON.parse(body, (_key, value: unknown, context?: { source: string }) =>
                    typeof value === "number" ? JSON.rawJSON(context!.source) : value,
                  ),
                  null,
                  2,
                );
                extractor = "json";
              } catch {
                text = body;
                extractor = "raw";
              }
            }

            if (!text.trim()) {
              const payload = headers ? null : await fetchProviderPayload(finalUrl);
              if (payload) {
                return payload;
              }
              extractionWarning =
                "The response contained no readable text." + unavailableFallbackHint;
            }

            const result = await directResult({
              contentType: normalizedContentType,
              title,
              extractor,
              text,
              warning:
                [responseTruncatedWarning, extractionWarning].filter(Boolean).join(" ") ||
                undefined,
              truncated: bodyResult.truncated,
            });
            return extractionWarning ? { ...result, recovery } : result;
          } finally {
            if (!res.bodyUsed) {
              void res.body?.cancel().catch(() => undefined);
            }
            await release();
          }
        };
        const runWebFetch = async (): Promise<Record<string, unknown>> => {
          throwIfFetchAborted(signal);
          const parsedUrl = URL.parse(url);
          if (!parsedUrl || !["http:", "https:"].includes(parsedUrl.protocol)) {
            throw new Error("Invalid URL: must be http or https");
          }
          const headersCacheKey = headers
            ? sha256Hex(JSON.stringify(Object.entries(headers)))
            : undefined;
          const cacheDiscriminators = [
            cacheScope ? `sandbox:${cacheScope}` : "",
            `user-agent:${sha256Hex(userAgent)}`,
            `readability:${readabilityEnabled}`,
            explicitProvider
              ? `provider:${explicitProvider}:${isSecretOwnerAvailable("capability", runtimeWebSecretOwnerId("fetch", explicitProvider))}`
              : "",
            ssrfPolicy ? `ssrf-policy:${sha256Hex(JSON.stringify(ssrfPolicy))}` : "",
            useTrustedEnvProxy ? "trusted-env-proxy" : "",
            headersCacheKey ? `headers:${headersCacheKey}` : "",
          ].filter(Boolean);
          const cacheKey = normalizeCacheKey(
            [
              `fetch:${parsedUrl.href}:${extractMode}:${fetchMaxChars}:${maxResponseBytes}`,
              ...cacheDiscriminators,
            ].join(":"),
          );
          const cached = readCache(FETCH_CACHE, cacheKey, cacheTtlMs);
          if (cached) {
            const spill = cached.value.spill;
            const sandbox = fetchOutput.sandbox;
            const available =
              !sandbox ||
              !isRecord(spill) ||
              typeof spill.path !== "string" ||
              (
                await sandbox.bridge?.stat({
                  filePath: spill.path,
                  cwd: sandbox.root,
                  expectedPolicyPath: spill.path,
                  signal,
                })
              )?.type === "file";
            throwIfFetchAborted(signal);
            if (available) {
              return { ...cached.value, cached: true };
            }
          }

          const payload = await fetchWebPayload(parsedUrl);
          throwIfFetchAborted(signal);
          if (
            (!deferredCredentialError || !payload.recovery) &&
            (!fetchOutput.sandbox || !payload.truncated || payload.spill)
          ) {
            writeCache(FETCH_CACHE, cacheKey, payload, cacheTtlMs);
          }
          return payload;
        };
        const { recovery, ...result } = await runWebFetch();
        if (
          recovery === "direct" ||
          recovery === "setup" ||
          recovery === "credential" ||
          recovery === "limit"
        ) {
          result.nextStep = unreadablePageNextStep(config, recovery, options?.terminal === true);
        }
        const {
          extractor: _extractor,
          length: _length,
          rawLength: _rawLength,
          fetchedAt: _fetchedAt,
          tookMs: _tookMs,
          ...modelView
        } = result;
        return textResult(JSON.stringify(modelView), result);
      } finally {
        clearProgressTimer();
      }
    },
  };
  return setToolTerminalPresentation(tool, (_params, result) =>
    formatWebFetchTerminalPresentation(result),
  );
}
