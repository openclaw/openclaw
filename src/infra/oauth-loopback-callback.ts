import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { parseOAuthAuthorizationInput } from "../plugin-sdk/provider-oauth-runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { oauthErrorHtml, renderOAuthPage } from "../shared/oauth-page.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import { closeHttpServers } from "./http-server-lifecycle.js";
import { OAUTH_PAGE_CSP } from "./oauth-page-csp.js";

export type OAuthLoopbackCallbackResult =
  | { type: "authorization_code"; code: string; state: string; parameters: URLSearchParams }
  | { type: "oauth_error"; error: string; errorDescription?: string };

export type OAuthLoopbackCallbackServer = {
  /** Bound redirect; differs from the requested one only when it asked for port 0. */
  redirectUrl: string;
  waitForCallback: () => Promise<OAuthLoopbackCallbackResult>;
  complete: (response: RenderedResponse & { status: number }) => Promise<void>;
  close: () => Promise<void>;
};

type RenderedResponse = { body: string; contentType: string };
type CorsOriginResolver = (originHeader: string | string[] | undefined) => string | undefined;

function unbracket(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isLoopbackAddress(address: string): boolean {
  if (address === "::1") {
    return true;
  }
  const octets = address.split(".").map(Number);
  return (
    octets.length === 4 && octets[0] === 127 && octets.every((octet) => octet >= 0 && octet <= 255)
  );
}

function resolveLoopbackHostname(hostname: string): string[] | Promise<string[]> {
  if (hostname === "127.0.0.1" || hostname === "::1") {
    return [hostname];
  }
  if (hostname !== "localhost") {
    throw new Error("OAuth callback redirect must use localhost, 127.0.0.1, or ::1");
  }
  return import("node:dns/promises").then(async ({ lookup }) => {
    const addresses = [
      ...new Set(
        (await lookup("localhost", { all: true, verbatim: true })).map(({ address }) => address),
      ),
    ];
    if (addresses.length === 0 || addresses.some((address) => !isLoopbackAddress(address))) {
      throw new Error("localhost did not resolve exclusively to loopback addresses");
    }
    return addresses;
  });
}

function resolveBindAddresses(
  redirectUrl: URL,
  bindHostname?: string,
  bindOnlyHostname?: string,
): string[] | Promise<string[]> {
  if (bindOnlyHostname !== undefined) {
    const hostname = unbracket(bindOnlyHostname);
    if (!["localhost", "127.0.0.1", "::1"].includes(hostname)) {
      throw new Error("OAuth callback bind must use localhost, 127.0.0.1, or ::1");
    }
    return [hostname];
  }
  const redirectHostname = unbracket(redirectUrl.hostname);
  const redirectAddresses = resolveLoopbackHostname(redirectHostname);
  const requestedHostname = bindHostname ? unbracket(bindHostname) : redirectHostname;
  if (requestedHostname === redirectHostname) {
    return redirectAddresses;
  }
  const requestedAddresses = resolveLoopbackHostname(requestedHostname);
  return Promise.all([redirectAddresses, requestedAddresses]).then(([redirect, requested]) => [
    ...new Set([...requested, ...redirect]),
  ]);
}

function prepareResponse(
  request: IncomingMessage,
  response: ServerResponse,
  resolveCorsOrigin?: CorsOriginResolver,
): void {
  response.setHeader("Connection", "close");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Security-Policy", OAUTH_PAGE_CSP);
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  const origin = resolveCorsOrigin?.(request.headers.origin);
  if (!origin) {
    return;
  }
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader(
    "Vary",
    "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
  );
  response.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  response.setHeader(
    "Access-Control-Allow-Headers",
    typeof request.headers["access-control-request-headers"] === "string"
      ? request.headers["access-control-request-headers"]
      : "content-type",
  );
  response.setHeader("Access-Control-Allow-Private-Network", "true");
  response.setHeader("Access-Control-Max-Age", "600");
}

/** Binds the authoritative loopback redirect before returning, then waits separately. */
export async function startOAuthLoopbackCallbackServer(params: {
  redirectUrl: string | URL;
  expectedState: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  bindHostname?: string;
  bindOnlyHostname?: string;
  deferResponse?: boolean;
  resolveCorsOrigin?: CorsOriginResolver;
  renderSuccess?: () => RenderedResponse;
  renderError?: (message: string) => RenderedResponse;
  /**
   * When set, a provider refusal (`error=`) keeps the listener open so the user can go back
   * and allow access; the refusal is reported here instead of settling the wait.
   */
  onRefusal?: (error: string) => void;
}): Promise<OAuthLoopbackCallbackServer> {
  const redirectUrl = new URL(params.redirectUrl);
  const redirectHostname = unbracket(redirectUrl.hostname);
  if (
    redirectUrl.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "::1"].includes(redirectHostname)
  ) {
    throw new Error("OAuth callback redirect must use HTTP on a loopback address");
  }
  if (
    !params.expectedState ||
    (params.timeoutMs !== undefined &&
      (!Number.isFinite(params.timeoutMs) || params.timeoutMs <= 0))
  ) {
    throw new Error("OAuth callback requires state and a positive timeout");
  }
  if (params.signal?.aborted) {
    throw new Error("OAuth callback cancelled");
  }

  if (params.bindHostname !== undefined && params.bindOnlyHostname !== undefined) {
    throw new Error("Choose either an additional or an exact OAuth callback bind host");
  }
  const resolvedAddresses = resolveBindAddresses(
    redirectUrl,
    params.bindHostname,
    params.bindOnlyHostname,
  );
  const addresses = Array.isArray(resolvedAddresses)
    ? resolvedAddresses
    : await racePromiseWithAbortSignal(
        resolvedAddresses,
        params.signal,
        () => new Error("OAuth callback cancelled"),
      );
  // URL parsing bounds the port; 0 asks the first bind for a free one.
  let port = redirectUrl.port ? Number(redirectUrl.port) : 80;
  const callbackPath = redirectUrl.pathname || "/";
  const { createServer } = await import("node:http");
  const servers: Server[] = [];
  let received = false;
  let settled = false;
  let pendingResponse: ServerResponse | undefined;
  let binding = true;
  let timeout: NodeJS.Timeout | undefined;
  let closePromise: Promise<void> | undefined;
  const callback = createDeferredCore<OAuthLoopbackCallbackResult>();
  void callback.promise.catch(() => undefined);
  const close = () =>
    binding ? Promise.resolve() : (closePromise ??= closeHttpServers(servers, { force: true }));
  const cleanup = () => {
    clearTimeout(timeout);
    params.signal?.removeEventListener("abort", onAbort);
  };
  const settleError = (error: unknown) => {
    if (settled) {
      return;
    }
    settled = true;
    pendingResponse = undefined;
    cleanup();
    callback.reject(error instanceof Error ? error : new Error("OAuth callback failed"));
    void close();
  };
  const onAbort = () => settleError(new Error("OAuth callback cancelled"));
  const settleResult = (result: OAuthLoopbackCallbackResult, response: ServerResponse) => {
    received = true;
    if (params.deferResponse) {
      // Admission consumes the callback, but cancellation owns the socket until verification ends.
      pendingResponse = response;
      response.once("close", () => {
        if (!response.writableFinished) {
          settleError(new Error("OAuth callback disconnected"));
        }
      });
      callback.resolve(result);
      return;
    }
    settled = true;
    cleanup();
    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      callback.resolve(result);
      void close();
    };
    response.once("finish", finish);
    response.once("close", finish);
  };
  const renderSuccess =
    params.renderSuccess ??
    (() => ({
      body: renderOAuthPage({
        title: "Authorization received",
        heading: "Authorization received",
        message: "Return to OpenClaw while it finishes signing in.",
      }),
      contentType: "text/html; charset=utf-8",
    }));
  const renderError =
    params.renderError ??
    ((message: string) => ({
      body: oauthErrorHtml(message),
      contentType: "text/html; charset=utf-8",
    }));
  const respond = (response: ServerResponse, status: number, rendered: RenderedResponse) => {
    response.writeHead(status, { "Content-Type": rendered.contentType });
    response.end(rendered.body);
  };
  const complete = async (rendered: RenderedResponse & { status: number }) => {
    if (settled || !pendingResponse) {
      return;
    }
    const response = pendingResponse;
    if (response.destroyed || response.writableFinished) {
      settleError(new Error("OAuth callback disconnected"));
      await close();
      return;
    }
    pendingResponse = undefined;
    const finished = new Promise<void>((resolve) => {
      response.once("finish", resolve);
      response.once("close", resolve);
    });
    respond(response, rendered.status, rendered);
    await finished;
    settled = true;
    cleanup();
    await close();
  };
  const handleRequest = (request: IncomingMessage, response: ServerResponse) => {
    try {
      prepareResponse(request, response, params.resolveCorsOrigin);
      if (received || settled) {
        respond(response, 409, renderError("OAuth callback was already received."));
      } else if (request.method === "OPTIONS") {
        response.writeHead(204).end();
      } else {
        let url: URL;
        try {
          url = new URL(request.url ?? "/", redirectUrl.origin);
        } catch {
          respond(response, 400, renderError("Invalid OAuth callback."));
          return;
        }
        if (url.pathname !== callbackPath) {
          respond(response, 404, renderError("Callback route not found."));
        } else if (request.method !== "GET") {
          response.setHeader("Allow", "GET, OPTIONS");
          respond(response, 405, renderError("Method not allowed."));
        } else if (
          url.searchParams.getAll("state").length !== 1 ||
          url.searchParams.get("state") !== params.expectedState
        ) {
          respond(response, 400, renderError("Invalid OAuth state."));
        } else if (url.searchParams.has("error") && params.onRefusal) {
          respond(
            response,
            400,
            renderError("Sign-in was not allowed. Go back to the sign-in page and allow access."),
          );
          params.onRefusal(url.searchParams.get("error")!);
        } else if (url.searchParams.has("error")) {
          const error = url.searchParams.get("error")!;
          const errorDescription = url.searchParams.get("error_description") ?? undefined;
          settleResult(
            { type: "oauth_error", error, ...(errorDescription ? { errorDescription } : {}) },
            response,
          );
          if (!params.deferResponse) {
            respond(response, 400, renderError("Authorization was not completed."));
          }
        } else {
          const code = url.searchParams.get("code")?.trim();
          if (!code || url.searchParams.getAll("code").length !== 1) {
            respond(response, 400, renderError("Missing OAuth authorization code."));
          } else {
            settleResult(
              {
                type: "authorization_code",
                code,
                state: params.expectedState,
                parameters: url.searchParams,
              },
              response,
            );
            if (!params.deferResponse) {
              respond(response, 200, renderSuccess());
            }
          }
        }
      }
    } catch (error) {
      if (!response.headersSent) {
        respond(response, 500, renderError("OAuth callback failed."));
      }
      settleError(error);
    }
  };

  params.signal?.addEventListener("abort", onAbort, { once: true });
  if (params.signal?.aborted) {
    onAbort();
    throw new Error("OAuth callback cancelled");
  }
  try {
    // A partial localhost bind lets browsers choose an unserved family, so fail as one unit.
    for (const address of addresses) {
      const server = createServer(handleRequest);
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, address, resolve);
      });
      if (port === 0) {
        const bound = server.address();
        if (!bound || typeof bound === "string") {
          throw new Error("OAuth callback failed to bind a TCP port");
        }
        // Later loopback families must serve the same redirect as the first bind.
        port = bound.port;
        redirectUrl.port = String(port);
      }
      server.removeAllListeners("error");
      server.on("error", settleError);
      if (settled) {
        throw new Error("OAuth callback cancelled");
      }
    }
  } catch (error) {
    binding = false;
    cleanup();
    await closeHttpServers(servers, { force: true });
    throw error;
  }
  binding = false;
  if (params.timeoutMs !== undefined) {
    timeout = setTimeout(() => settleError(new Error("OAuth callback timeout")), params.timeoutMs);
  }
  return {
    redirectUrl: redirectUrl.toString(),
    waitForCallback: () => callback.promise,
    complete,
    close: async () => {
      if (!settled) {
        settleError(new Error("OAuth callback cancelled"));
      }
      await close();
    },
  };
}

/**
 * Waits for the browser to return to the loopback listener and, at the same time, for the
 * person to paste the address the browser ended on. The first answer wins and the paste is
 * cancelled. Without a listener (busy port) only the paste answers; a failed listener leaves
 * the paste open. A failed paste (the person cancelled) ends the wait. `paste` resolves only
 * with input that answers this sign-in; the pasted address's parameters reach the caller.
 */
export async function waitForOAuthRedirect(params: {
  server: Pick<OAuthLoopbackCallbackServer, "waitForCallback"> | undefined;
  paste: ((signal: AbortSignal) => Promise<string>) | undefined;
  expectedState: string;
  signInUrl?: string;
  signal?: AbortSignal;
}): Promise<OAuthLoopbackCallbackResult> {
  params.signal?.throwIfAborted();
  const pasteAbort = new AbortController();
  const pasteSignal = params.signal
    ? AbortSignal.any([params.signal, pasteAbort.signal])
    : pasteAbort.signal;
  const pasted = params.paste?.(pasteSignal).then((input): OAuthLoopbackCallbackResult => {
    const { code } = parseOAuthAuthorizationInput(input, {
      state: params.expectedState,
      ...(params.signInUrl ? { signInUrl: params.signInUrl } : {}),
    });
    const value = input
      .trim()
      .replace(/^(["'`“‘])([\s\S]*)["'`”’]$/u, "$2")
      .trim();
    const parameters = URL.parse(value)?.searchParams ?? new URLSearchParams(value.split("#")[0]);
    return { type: "authorization_code", code, state: params.expectedState, parameters };
  });
  const listened = params.server?.waitForCallback();
  // The losing wait settles after the winner; its rejection is expected.
  void pasted?.catch(() => undefined);
  void listened?.catch(() => undefined);
  const answers = [
    ...(pasted ? [pasted] : []),
    ...(listened ? [pasted ? listened.catch(() => new Promise<never>(() => {})) : listened] : []),
  ];
  if (answers.length === 0) {
    throw new Error("Sign-in needs a loopback listener or a paste prompt");
  }
  try {
    return await racePromiseWithAbortSignal(Promise.race(answers), params.signal);
  } finally {
    pasteAbort.abort();
  }
}
