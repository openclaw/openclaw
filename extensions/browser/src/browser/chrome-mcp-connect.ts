import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createSubsystemLogger, redactToolPayloadText } from "openclaw/plugin-sdk/logging-core";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { racePromiseWithAbortSignal, raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { redactCdpUrl } from "./cdp.helpers.js";
import {
  CHROME_MCP_HANDSHAKE_TIMEOUT_MS,
  type ChromeMcpSession,
  type ChromeMcpSessionOwner,
  type NormalizedChromeMcpProfileOptions,
} from "./chrome-mcp-contracts.js";
import {
  drainStderr,
  redactChromeMcpDiagnosticTextWithLocalPaths,
  redactChromeMcpLocalPathForDiagnostic,
  redactChromeMcpProfileLabelForDiagnostic,
} from "./chrome-mcp-diagnostics.js";
import { refreshChromeMcpCleanupProcess } from "./chrome-mcp-process.js";
import { BrowserProfileUnavailableError } from "./errors.js";

const log = createSubsystemLogger("browser").child("chrome-mcp");
export function createChromeMcpSession(
  owner: ChromeMcpSessionOwner,
  profileName: string,
  options: NormalizedChromeMcpProfileOptions,
): ChromeMcpSession {
  const transport = new StdioClientTransport({
    command: options.command,
    args: options.args,
    env: options.env,
    stderr: "pipe",
  });
  const client = new Client(
    {
      name: "openclaw-browser",
      version: "0.0.0",
    },
    { versionNegotiation: { mode: "legacy" } },
  );
  const getStderr = drainStderr(transport);
  const startTransport = transport.start.bind(transport);
  let spawned = false;
  const session: ChromeMcpSession = {
    client,
    transport,
    closeTransport: transport.close.bind(transport),
    ready: Promise.resolve(),
    processCleanup: { status: "open" },
  };
  transport.start = async () => {
    await startTransport();
    spawned = true;
    await refreshChromeMcpCleanupProcess(session);
  };
  client.close = transport.close = () => owner.close(session);
  const handshakeMs = resolveTimeoutMs(
    "plugin.browser.mcp.handshake",
    CHROME_MCP_HANDSHAKE_TIMEOUT_MS,
  );
  const ready = (async () => {
    try {
      await waitForChromeMcpOperation(
        (async () => {
          await client.connect(transport, { timeout: handshakeMs });
          const tools = await client.request({ method: "tools/list" }, { timeout: handshakeMs });
          session.tools = tools.tools;
          if (!tools.tools.some((tool) => tool.name === "list_pages")) {
            throw new Error("Chrome MCP server did not expose the expected navigation tools.");
          }
          await refreshChromeMcpCleanupProcess(session);
        })(),
        undefined,
        {
          ms: handshakeMs,
          error: () => new Error("Chrome MCP handshake timed out"),
          unref: true,
        },
      );
    } catch (err) {
      try {
        await transport.close();
        const stderr = transport.stderr;
        if (spawned && stderr instanceof Readable) {
          await finished(stderr, { readable: true, writable: false, cleanup: true });
        }
      } finally {
        const stderr = getStderr();
        if (stderr) {
          log.warn(
            `Chrome MCP attach failed for profile "${redactChromeMcpProfileLabelForDiagnostic(profileName)}". Subprocess stderr:\n${redactChromeMcpDiagnosticTextWithLocalPaths(stderr)}`,
          );
        }
      }
      const targetLabel = options.browserUrl
        ? `the configured Chrome endpoint (${redactToolPayloadText(redactCdpUrl(options.browserUrl) ?? options.browserUrl)})`
        : options.userDataDir
          ? `the configured Chromium user data dir (${redactChromeMcpLocalPathForDiagnostic(options.userDataDir)})`
          : "Google Chrome's default profile";
      const detail = redactChromeMcpDiagnosticTextWithLocalPaths(
        err instanceof Error ? err.message : String(err),
      );
      throw new BrowserProfileUnavailableError(
        `Chrome MCP existing-session attach failed for profile "${redactChromeMcpProfileLabelForDiagnostic(profileName)}". ` +
          `Make sure ${targetLabel} is running locally with remote debugging enabled. ` +
          `Details: ${detail}`,
      );
    }
  })();
  ready.catch(() => {});

  session.ready = ready;
  return session;
}

export async function waitForChromeMcpReady(
  session: ChromeMcpSession,
  profileName: string,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<void> {
  await waitForChromeMcpOperation(
    session.ready,
    signal,
    timeoutMs && timeoutMs > 0
      ? {
          ms: timeoutMs,
          error: () =>
            new BrowserProfileUnavailableError(
              `Chrome MCP existing-session attach for profile "${redactChromeMcpProfileLabelForDiagnostic(profileName)}" timed out after ${timeoutMs}ms.`,
            ),
        }
      : undefined,
  );
}

async function waitForChromeMcpOperation<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
  timeout?: { ms: number; error: () => Error; unref?: boolean },
): Promise<T> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("aborted");
  }
  const abortError = (aborted: AbortSignal) =>
    toErrorObject(aborted.reason ?? new Error("aborted"), "Non-Error rejection");
  if (!timeout) {
    return await racePromiseWithAbortSignal(pending, signal, abortError);
  }
  return await raceWithTimeout(
    pending,
    timeout.ms,
    () => {
      throw timeout.error();
    },
    {
      ref: !timeout.unref,
      signal,
      onAbort: (aborted) => {
        throw abortError(aborted);
      },
    },
  );
}
