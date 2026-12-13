import { findMarkdownLinkSourceSpans } from "../../packages/markdown-core/src/link-spans.js";
import { decodeResponseBytes } from "../agents/tools/web-shared.js";
import { finalizeInboundContext } from "../auto-reply/reply/inbound-context.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { applyTemplate } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { createAbortError, isAbortError } from "../infra/abort-signal.js";
import { cancelUnreadResponseBody, readResponseWithLimit } from "../infra/http-body.js";
import { fetchWithSsrFGuard, GUARDED_FETCH_MODE } from "../infra/net/fetch-guard.js";
import { isBlockedHostnameOrIp } from "../infra/net/ssrf.js";
import { CLI_OUTPUT_MAX_BUFFER } from "../media-understanding/defaults.js";
import { resolveScopeDecision, resolveTimeoutMs } from "../media-understanding/resolve.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { DEFAULT_LINK_TIMEOUT_SECONDS, DEFAULT_MAX_LINKS } from "./defaults.js";

const BARE_LINK_RE = /https?:\/\/\S+/gi;

function isLinkUrlTemplate(value: string): boolean {
  return value.includes("LinkUrl") || value.includes("LinkFinalUrl");
}

async function fetchLinkContent(params: {
  timeoutMs: number;
  url: string;
  signal?: AbortSignal;
}): Promise<{ content: string; finalUrl: string } | null> {
  const { response, finalUrl, release } = await fetchWithSsrFGuard({
    outboundHttpFamily: "web-fetch",
    url: params.url,
    timeoutMs: params.timeoutMs,
    mode: GUARDED_FETCH_MODE.STRICT,
    auditContext: "link-understanding",
    signal: params.signal,
    init: {
      headers: {
        Accept: "text/*,application/json,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "User-Agent": "OpenClaw-LinkUnderstanding/1.0",
      },
    },
  });
  try {
    if (!response.ok) {
      // Do not await: a debug-capture tee settles only after its sibling branch cancels.
      void cancelUnreadResponseBody(response);
      throw new Error(`Link fetch failed with HTTP ${response.status}`);
    }
    const buffer = await readResponseWithLimit(response, CLI_OUTPUT_MAX_BUFFER);
    const content = decodeResponseBytes(response, buffer).trim();
    if (!content) {
      return null;
    }
    return { content, finalUrl };
  } finally {
    await release();
  }
}

function collectLinks(message: string, maxLinks: number) {
  // Display-only Markdown citations must not trigger link fetches.
  const chunks: string[] = [];
  let cursor = 0;
  for (const [start, end] of findMarkdownLinkSourceSpans(message)) {
    chunks.push(message.slice(cursor, start), " ");
    cursor = end;
  }
  chunks.push(message.slice(cursor));
  const seen = new Set<string>();
  const links: string[] = [];
  for (const match of chunks.join("").matchAll(BARE_LINK_RE)) {
    const raw = match[0]?.trim();
    if (!raw) {
      continue;
    }
    const parsed = URL.parse(raw);
    if (
      !parsed ||
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      isBlockedHostnameOrIp(parsed.hostname) ||
      seen.has(raw)
    ) {
      continue;
    }
    seen.add(raw);
    links.push(raw);
    if (links.length >= maxLinks) {
      break;
    }
  }
  return links;
}

export type PreparedLinkOutputs = {
  suffix: string;
  render: (message: string) => string;
};

export async function applyLinkUnderstanding(params: {
  onPrepared?: (links: PreparedLinkOutputs) => void;
  ctx: MsgContext;
  cfg: OpenClawConfig;
  signal?: AbortSignal;
}): Promise<void> {
  const config = params.cfg.tools?.links;
  if (!config || config.enabled === false) {
    return;
  }

  const scopeDecision = resolveScopeDecision({ scope: config.scope, ctx: params.ctx });
  if (scopeDecision === "deny") {
    if (shouldLogVerbose()) {
      logVerbose("Link understanding disabled by scope policy.");
    }
    return;
  }

  const message = (params.ctx.CommandBody ?? params.ctx.RawBody ?? params.ctx.Body ?? "").trim();
  if (!message) {
    return;
  }
  const maxLinks =
    typeof config.maxLinks === "number" && Number.isFinite(config.maxLinks) && config.maxLinks > 0
      ? Math.floor(config.maxLinks)
      : DEFAULT_MAX_LINKS;
  const links = collectLinks(message, maxLinks);
  if (links.length === 0) {
    return;
  }

  const entries = config?.models ?? [];
  if (entries.length === 0) {
    return;
  }

  const outputs: string[] = [];
  const byUrl = params.onPrepared ? new Map<string, string>() : undefined;
  // Fetch honors the global timeout, or the slowest configured processor.
  const timeoutMs =
    config.timeoutSeconds != null
      ? resolveTimeoutMs(config.timeoutSeconds, DEFAULT_LINK_TIMEOUT_SECONDS)
      : Math.max(
          ...entries.map((entry) =>
            resolveTimeoutMs(entry.timeoutSeconds, DEFAULT_LINK_TIMEOUT_SECONDS),
          ),
        );
  for (const url of links) {
    if (params.signal?.aborted) {
      break;
    }
    let fetched: Awaited<ReturnType<typeof fetchLinkContent>>;
    try {
      fetched = await fetchLinkContent({ url, timeoutMs, signal: params.signal });
    } catch (err) {
      if (params.signal?.aborted) {
        throw createAbortError("Link understanding fetch aborted", { cause: params.signal.reason });
      }
      if (isAbortError(err)) {
        throw err;
      }
      if (shouldLogVerbose()) {
        logVerbose("Link understanding fetch blocked or failed.");
      }
      continue;
    }
    if (!fetched) {
      continue;
    }
    let output: string | undefined;
    for (const entry of entries) {
      if (params.signal?.aborted) {
        break;
      }
      try {
        if ((entry.type ?? "cli") !== "cli") {
          continue;
        }
        const command = entry.command.trim();
        if (!command) {
          continue;
        }
        const args = entry.args ?? [];
        const name = (command.split(/[\\/]/).pop() ?? command).toLowerCase();
        if ((name === "curl" || name === "wget") && args.some(isLinkUrlTemplate)) {
          // Guarded fetch already supplied content for these fetch-only entries.
          output = fetched.content;
          break;
        }
        const templCtx = { ...params.ctx };
        const argv = [
          command,
          ...args
            .filter((arg) => !isLinkUrlTemplate(arg))
            .map((arg) => applyTemplate(arg, templCtx)),
        ];
        const result = await runCommandWithTimeout(argv, {
          timeoutMs: resolveTimeoutMs(
            entry.timeoutSeconds ?? config.timeoutSeconds,
            DEFAULT_LINK_TIMEOUT_SECONDS,
          ),
          input: fetched.content,
          signal: params.signal,
          // Processor descendants share the reply's cancellation lifetime.
          killProcessTree: true,
          env: { OPENCLAW_LINK_FINAL_URL: fetched.finalUrl, OPENCLAW_LINK_URL: url },
        });
        if (params.signal?.aborted) {
          throw createAbortError("Link understanding command aborted", {
            cause: params.signal.reason,
          });
        }
        if (result.code !== 0) {
          throw new Error(
            `Link understanding command exited with code ${result.code ?? "unknown"}`,
          );
        }
        output = result.stdout.trim();
        if (output) {
          break;
        }
      } catch (err) {
        if (isAbortError(err)) {
          throw err;
        }
        if (shouldLogVerbose()) {
          logVerbose("Link understanding CLI failed; trying the next entry.");
        }
      }
    }
    if (params.signal?.aborted) {
      break;
    }
    const text = output || fetched.content;
    outputs.push(text);
    byUrl?.set(url, text);
  }

  if (outputs.length === 0 || params.signal?.aborted) {
    return;
  }

  params.ctx.LinkUnderstanding = [...(params.ctx.LinkUnderstanding ?? []), ...outputs];
  const suffix = outputs.join("\n");
  const enrich = (body?: string) => {
    const base = (body ?? "").trim();
    return base ? `${base}\n\n${suffix}` : suffix;
  };
  // Preserve channel/media preparation independently from the transport body.
  params.ctx.agentText = enrich(params.ctx.agentText ?? params.ctx.BodyForAgent ?? params.ctx.Body);
  params.ctx.Body = enrich(params.ctx.Body);
  if (params.ctx.MediaUnderstandingTranscriptText !== undefined) {
    params.ctx.MediaUnderstandingTranscriptText = enrich(
      params.ctx.MediaUnderstandingTranscriptText,
    );
  }
  finalizeInboundContext(params.ctx, { forceBodyForCommands: true });
  if (byUrl) {
    params.onPrepared?.({
      suffix: `\n\n${suffix}`,
      render: (text) => {
        const retained = collectLinks(text, maxLinks).flatMap((url) => byUrl.get(url) ?? []);
        return retained.length ? `\n\n${retained.join("\n")}` : "";
      },
    });
  }
}
