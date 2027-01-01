const CACHE_PREFIX = "openclaw-control-";
const EMBEDDED_CACHE_VERSION = "__OPENCLAW_CONTROL_UI_BUILD_ID__";
const URL_CACHE_VERSION = new URL(self.location.href).searchParams
  .get("v")
  ?.replace(/[^a-zA-Z0-9._-]/g, "-");
const CACHE_VERSION =
  (EMBEDDED_CACHE_VERSION !== "__OPENCLAW_CONTROL_UI_BUILD_ID__"
    ? EMBEDDED_CACHE_VERSION
    : URL_CACHE_VERSION) || "dev";
const OFFLINE_BOOT = null;
const NAVIGATION_TIMEOUT_MS = 10_000;
const NATIVE_AUTH_PARAM = "openclaw_http_auth";
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}${OFFLINE_BOOT ? `-${OFFLINE_BOOT.id}` : ""}`;
const SCOPE_URL = new URL(self.registration.scope);
const SCOPE_PATH = SCOPE_URL.pathname.endsWith("/") ? SCOPE_URL.pathname : `${SCOPE_URL.pathname}/`;

function controlUiPathname(url) {
  if (url.origin !== SCOPE_URL.origin) {
    return null;
  }
  if (url.pathname === SCOPE_URL.pathname) {
    return "/";
  }
  return url.pathname.startsWith(SCOPE_PATH) ? `/${url.pathname.slice(SCOPE_PATH.length)}` : null;
}

function controlUiNavigationRoute(url) {
  const pathname = controlUiPathname(url);
  if (pathname === null) {
    return null;
  }
  const route = pathname.replace(/\/$/u, "") || "/";
  return route === "/" ||
    route === "/index.html" ||
    OFFLINE_BOOT?.routes.includes(route.toLowerCase()) ||
    OFFLINE_BOOT?.routePrefixes.some((prefix) => pathname.startsWith(prefix))
    ? route
    : null;
}

function controlUiSourceRoute(url) {
  if (controlUiPathname(url) === "/__openclaw__/session-entry") {
    const target = url.searchParams.get("path");
    return target?.startsWith("/") ? controlUiNavigationRoute(new URL(target, SCOPE_URL)) : null;
  }
  return controlUiNavigationRoute(url);
}

function isHttpSignIn(response) {
  return response.status === 401 && response.headers.has("WWW-Authenticate");
}

function isControlUiChatClient(url) {
  const pathname = controlUiPathname(new URL(url));
  return pathname === "/" || pathname === "/chat" || pathname?.startsWith("/chat/") === true;
}

function isControlUiDocumentPathname(pathname) {
  return ["/approve", "/ask"].some(
    (route) => pathname === route || pathname.startsWith(`${route}/`),
  );
}

self.addEventListener("message", (event) => {
  if (
    event.data?.type === "openclaw-retire-early-open" &&
    event.source?.type === "window" &&
    controlUiPathname(new URL(event.source.url)) !== null
  ) {
    signedIn = false;
    event.waitUntil(retireEarlyOpen());
    return;
  }
  if (
    event.data?.type === "openclaw-foreground-activity" &&
    event.source?.type === "window" &&
    controlUiPathname(new URL(event.source.url)) !== null
  ) {
    if (event.data.active === true) {
      foregroundClients.add(event.source.id);
      pauseBackgroundDownloads();
    } else if (foregroundClients.delete(event.source.id)) {
      foregroundSettledAt = Date.now();
    }
  }
  if (event.data?.type === "sw-version-probe") {
    event.ports[0]?.postMessage({ type: "sw-updated", version: CACHE_VERSION });
    if (OFFLINE_BOOT) {
      event.waitUntil(prepareOfflineShell());
      if (event.data.offlinePrecache) {
        signedIn = event.data.signedIn === true;
        if (signedIn) {
          const route =
            event.source?.type === "window"
              ? controlUiSourceRoute(new URL(event.source.url))
              : null;
          if (route) {
            earlyOpenRoutes.add(route);
          }
        } else {
          event.waitUntil(retireEarlyOpen());
        }
        const { saveData, effectiveType } = event.data.offlinePrecache;
        const skip = saveData
          ? "save-data"
          : /^(slow-)?2g$/u.test(effectiveType)
            ? "slow-connection"
            : null;
        deferredAllowed = !skip;
        if (skip) {
          deferredController?.abort();
          console.info("OpenClaw deferred offline download skipped:", skip);
        } else {
          event.waitUntil(prepareDeferredAssets());
        }
      }
    }
  }
});

const OFFLINE_SHELL_URL = new URL(`${SCOPE_PATH}__offline_shell__`, SCOPE_URL).href;
const EARLY_OPEN_URL = new URL(`${SCOPE_PATH}__early_open__`, SCOPE_URL).href;
const EARLY_OPEN_PATH_LIMIT = 32;

function cacheableResponse(response) {
  return (
    response.ok &&
    !response.redirected &&
    !/(?:^|,)\s*(?:no-store|private)(?:\s|,|=|$)/i.test(
      response.headers.get("Cache-Control") || "",
    ) &&
    !/(?:^|,)\s*(?:cookie|authorization|x-openclaw-gateway-authorization)\s*(?:,|$)/i.test(
      response.headers.get("Vary") || "",
    ) &&
    !response.headers.has("WWW-Authenticate") &&
    !response.headers.has("Set-Cookie") &&
    !response.headers.get("Content-Type")?.toLowerCase().includes("text/html")
  );
}

let offlinePreparation;
let offlineController;
function prepareOfflineShell() {
  if (!OFFLINE_BOOT || !self.navigator.onLine) {
    return Promise.resolve();
  }
  if (!offlinePreparation) {
    offlinePreparation = (async () => {
      if (await caches.match(OFFLINE_SHELL_URL, { cacheName: CACHE_NAME })) {
        return;
      }
      const deadline = Date.now() + 60_000;
      while (await waitForForeground(deadline)) {
        const controller = new AbortController();
        offlineController = controller;
        const timeout = setTimeout(() => controller.abort(), deadline - Date.now());
        try {
          await precacheOfflineShell(controller.signal);
        } finally {
          clearTimeout(timeout);
          offlineController = undefined;
        }
        if (!controller.signal.aborted) {
          return;
        }
      }
    })()
      .catch(() => {})
      .finally(() => {
        offlinePreparation = undefined;
      });
  }
  return offlinePreparation;
}

async function completeCacheNames() {
  const names = (await caches.keys()).filter((name) => name.startsWith(CACHE_PREFIX)).toReversed();
  const complete = [];
  for (const name of names) {
    if (await caches.match(OFFLINE_SHELL_URL, { cacheName: name })) {
      complete.push(name);
    }
  }
  return complete;
}

async function retireOldCaches() {
  const complete = await completeCacheNames();
  const previous = complete.find((name) => name !== CACHE_NAME);
  const retired = (await caches.keys()).filter(
    (name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME && name !== previous,
  );
  if (OFFLINE_BOOT && retired.length) {
    try {
      const cache = await caches.open(CACHE_NAME);
      for (const asset of [...OFFLINE_BOOT.assets, ...OFFLINE_BOOT.deferredAssets]) {
        await reuseOfflineAsset(cache, asset, retired);
      }
    } catch {}
  }
  await Promise.all(retired.map((name) => caches.delete(name)));
}

async function matchOfflineShell(fallback = Response.error()) {
  try {
    const current = await caches.match(OFFLINE_SHELL_URL, { cacheName: CACHE_NAME });
    if (current) {
      return current;
    }
    for (const name of await completeCacheNames()) {
      const response = await caches.match(OFFLINE_SHELL_URL, { cacheName: name });
      if (response) {
        return response;
      }
    }
  } catch {}
  return fallback;
}

async function isCachedOfflineAsset(response, integrity) {
  if (!response || !cacheableResponse(response)) {
    return false;
  }
  try {
    const digest = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
    return "sha256-" + btoa(String.fromCharCode(...new Uint8Array(digest))) === integrity;
  } catch {
    return false;
  }
}

async function reuseOfflineAsset(cache, asset, previous) {
  const url = new URL(asset.path, new URL(SCOPE_PATH, SCOPE_URL)).href;
  for (const name of [CACHE_NAME, ...previous]) {
    const cached = await caches.match(url, { cacheName: name });
    if (await isCachedOfflineAsset(cached?.clone(), asset.integrity)) {
      if (name !== CACHE_NAME) {
        await cache.put(url, cached);
      }
      return true;
    }
  }
  return false;
}

const failedAssetFetches = new WeakSet();

async function cacheOfflineAsset(cache, asset, signal, previous) {
  try {
    if (await reuseOfflineAsset(cache, asset, previous)) {
      return true;
    }
    if (!self.navigator.onLine || signal.aborted) {
      return false;
    }
    const url = new URL(asset.path, new URL(SCOPE_PATH, SCOPE_URL)).href;
    const response = await fetch(url, {
      ...(failedAssetFetches.has(asset) ? { cache: "reload" } : {}),
      credentials: "same-origin",
      redirect: "error",
      integrity: asset.integrity,
      signal,
      priority: "low",
    }).catch(() => null);
    if (!response) {
      if (!signal.aborted) {
        failedAssetFetches.add(asset);
      }
      return false;
    }
    failedAssetFetches.delete(asset);
    if (!cacheableResponse(response) || signal.aborted) {
      return false;
    }
    await cache.put(url, response);
    return true;
  } catch {
    return false;
  }
}

let signedIn = false;
let earlyOpenGeneration = 0;
let earlyOpenRetiring;
const earlyOpenRoutes = new Set();
let deferredAllowed = false;
let deferredPreparation;
let deferredController;
let foregroundRequests = 0;
let foregroundSettledAt = 0;
const foregroundClients = new Set();

function retireEarlyOpen() {
  earlyOpenGeneration += 1;
  earlyOpenRoutes.clear();
  const clear = caches
    .open(CACHE_NAME)
    .then((cache) => cache.delete(EARLY_OPEN_URL))
    .catch(() => {})
    .finally(() => {
      if (earlyOpenRetiring === clear) {
        earlyOpenRetiring = undefined;
      }
    });
  earlyOpenRetiring = clear;
  return clear;
}

async function readEarlyOpen() {
  try {
    const record = await (await caches.match(EARLY_OPEN_URL, { cacheName: CACHE_NAME }))?.json();
    const waitMs = Number(record?.waitMs);
    const paths = Array.isArray(record?.paths)
      ? record.paths.filter((entry) => typeof entry === "string")
      : [];
    return Number.isFinite(waitMs) && waitMs > 0 ? { waitMs, paths } : null;
  } catch {
    return null;
  }
}

async function updateEarlyOpen(cache, route, waitMs, generation) {
  const existing = await readEarlyOpen();
  if (generation !== earlyOpenGeneration) {
    return;
  }
  const paths = (existing?.paths ?? []).filter((entry) => entry !== route);
  const nextWaitMs = waitMs > 0 ? waitMs : (existing?.waitMs ?? 0);
  if (waitMs > 0) {
    paths.push(route);
  }
  if (paths.length && nextWaitMs > 0) {
    await cache.put(
      EARLY_OPEN_URL,
      new Response(
        JSON.stringify({ waitMs: nextWaitMs, paths: paths.slice(-EARLY_OPEN_PATH_LIMIT) }),
        { headers: { "Content-Type": "application/json" } },
      ),
    );
  } else {
    await cache.delete(EARLY_OPEN_URL);
  }
}

async function runDeferredStep(deadline, initialQuietUntil, run) {
  if (!deferredAllowed || !self.navigator.onLine || Date.now() >= deadline) {
    return null;
  }
  if (!(await waitForForeground(deadline, initialQuietUntil))) {
    return null;
  }
  const controller = new AbortController();
  deferredController = controller;
  const timeout = setTimeout(() => controller.abort(), deadline - Date.now());
  try {
    return { value: await run(controller.signal), aborted: controller.signal.aborted };
  } catch {
    return controller.signal.aborted ? { value: undefined, aborted: true } : null;
  } finally {
    clearTimeout(timeout);
    deferredController = undefined;
  }
}

async function waitForForeground(deadline, initialQuietUntil = 0) {
  while (Date.now() < deadline) {
    if (foregroundClients.size) {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const liveIds = new Set(clients.map((client) => client.id));
      for (const id of foregroundClients) {
        if (!liveIds.has(id)) {
          foregroundClients.delete(id);
          foregroundSettledAt = Date.now();
        }
      }
    }
    const quietMs = Math.max(initialQuietUntil, foregroundSettledAt + 1_000) - Date.now();
    if (!foregroundClients.size && !foregroundRequests && quietMs <= 0) {
      return true;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, Math.min(deadline - Date.now(), Math.max(quietMs, 1_000)));
    });
  }
  return false;
}

function prepareDeferredAssets() {
  if (!deferredPreparation) {
    deferredPreparation = (async () => {
      await prepareOfflineShell();
      if (!(await caches.match(OFFLINE_SHELL_URL, { cacheName: CACHE_NAME }))) {
        return;
      }
      const cache = await caches.open(CACHE_NAME);
      const previous = (await completeCacheNames()).filter((name) => name !== CACHE_NAME);
      const deadline = Date.now() + 60_000;
      const initialQuietUntil = Date.now() + 1_000;
      for (let index = 0; index < OFFLINE_BOOT.deferredAssets.length;) {
        const step = await runDeferredStep(deadline, initialQuietUntil, (signal) =>
          Promise.all(
            OFFLINE_BOOT.deferredAssets
              .slice(index, index + 4)
              .map((asset) => cacheOfflineAsset(cache, asset, signal, previous)),
          ),
        );
        if (!step) {
          return;
        }
        if (step.aborted) {
          continue;
        }
        if (!step.value.every(Boolean)) {
          return;
        }
        index += 4;
      }
      while (earlyOpenRoutes.size > 0) {
        if (!signedIn) {
          return;
        }
        const [route] = earlyOpenRoutes;
        const generation = earlyOpenGeneration;
        const step = await runDeferredStep(deadline, initialQuietUntil, (signal) => {
          if (!signedIn || generation !== earlyOpenGeneration) {
            return null;
          }
          return fetch(new URL(`${SCOPE_PATH}${route.slice(1)}`, SCOPE_URL).href, {
            method: "GET",
            headers: { Accept: "text/html" },
            credentials: "omit",
            cache: "no-store",
            redirect: "manual",
            signal,
          });
        });
        if (!step) {
          return;
        }
        if (step.aborted) {
          void step.value?.body?.cancel?.().catch(() => {});
          continue;
        }
        if (!step.value) {
          return;
        }
        earlyOpenRoutes.delete(route);
        void step.value.body?.cancel?.().catch(() => {});
        if (!signedIn || generation !== earlyOpenGeneration) {
          return;
        }
        if (isHttpSignIn(step.value) || step.value.type === "opaqueredirect") {
          await retireEarlyOpen();
          return;
        }
        const waitMs = Number(step.value.headers.get("X-OpenClaw-Saved-Page-Wait-Ms"));
        await updateEarlyOpen(
          cache,
          route,
          (step.value.status === 200 || step.value.status === 404) &&
            Number.isFinite(waitMs) &&
            waitMs > 0
            ? waitMs
            : 0,
          generation,
        );
      }
    })()
      .catch(() => {})
      .finally(() => {
        deferredPreparation = undefined;
      });
  }
  return deferredPreparation;
}

function pauseBackgroundDownloads() {
  offlineController?.abort();
  deferredController?.abort();
}

function respondToControlUiRequest(event, respond) {
  foregroundRequests++;
  pauseBackgroundDownloads();
  event.respondWith(
    respond().finally(() => {
      foregroundRequests--;
      foregroundSettledAt = Date.now();
    }),
  );
}

async function precacheOfflineShell(signal) {
  if (await caches.match(OFFLINE_SHELL_URL, { cacheName: CACHE_NAME })) {
    return;
  }
  const cache = await caches.open(CACHE_NAME);
  const previous = (await caches.keys()).filter(
    (name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME,
  );
  for (let index = 0; index < OFFLINE_BOOT.assets.length; index += 4) {
    if (signal.aborted) {
      return;
    }
    const ready = await Promise.all(
      OFFLINE_BOOT.assets
        .slice(index, index + 4)
        .map((asset) => cacheOfflineAsset(cache, asset, signal, previous)),
    );
    if (!ready.every(Boolean)) {
      return;
    }
  }
  const escapedPath = SCOPE_PATH.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  let html = OFFLINE_BOOT.html
    .replaceAll('src="./', () => `src="${escapedPath}`)
    .replaceAll('href="./', () => `href="${escapedPath}`)
    .replace(
      "<html",
      () => `<html data-openclaw-control-ui-base-path="${escapedPath.slice(0, -1)}"`,
    );
  let csp = OFFLINE_BOOT.csp;
  const importMap = /(<script\b[^>]*\btype="importmap"[^>]*>)([\s\S]*?)(<\/script>)/u.exec(html);
  if (importMap) {
    const rooted = importMap[2].replaceAll(
      '"./assets/',
      JSON.stringify(`${SCOPE_PATH}assets/`).slice(0, -1),
    );
    const [previousHash, rootedHash] = await Promise.all(
      [importMap[2], rooted].map(async (source) => {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
        return `'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`;
      }),
    );
    html = html.replace(importMap[0], () => importMap[1] + rooted + importMap[3]);
    csp = csp.replace(previousHash, rootedHash);
  }
  await cache.put(
    OFFLINE_SHELL_URL,
    new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": csp,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      },
    }),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(prepareOfflineShell().then(() => self.skipWaiting()));
});

self.serviceWorker?.addEventListener("statechange", () => {
  if (self.serviceWorker.state === "installed") {
    const now = Date.now();
    void waitForForeground(now + 10_000, now + 1_000).then(() => {
      if (self.serviceWorker.state === "installed") {
        void self.skipWaiting();
      }
    });
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      await Promise.all([self.clients.claim(), retireOldCaches()]);
      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const client of windowClients) {
        if (isControlUiChatClient(client.url)) {
          client.postMessage({ type: "sw-updated", version: CACHE_VERSION }, []);
        }
      }
    })(),
  );
});

async function reportControlUiHttpFailure(event) {
  if (!event.clientId || event.request.headers.get("X-OpenClaw-Reachability-Probe") === "1") {
    return;
  }
  try {
    const client = await self.clients.get(event.clientId);
    if (client?.type === "window" && controlUiPathname(new URL(client.url)) !== null) {
      client.postMessage({ type: "openclaw-http-request-failed" }, []);
    }
  } catch {}
}

async function isRecoveryWindow(clientId) {
  try {
    const client = await self.clients.get(clientId);
    if (client?.type === "window") {
      // Client.url keeps the navigation URL after the page removes the marker with replaceState.
      const url = new URL(client.url);
      return controlUiPathname(url) !== null && url.searchParams.has("openclaw_mount_recovery");
    }
  } catch {}
  return false;
}

// This classic worker can't import the Gateway's header helper. A quoted
// extension can contain commas and escaped quotes without starting a directive.
function splitCacheDirectives(value) {
  const directives = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    if (quoted && value[i] === "\\") {
      i++;
    } else if (value[i] === '"') {
      quoted = !quoted;
    } else if (!quoted && value[i] === ",") {
      directives.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quoted) {
    return null;
  }
  directives.push(value.slice(start).trim());
  return directives;
}

function reusableBundleMiss(response, path, requestedAt) {
  if (response.status !== 404 || response.redirected || response.headers.has("WWW-Authenticate")) {
    return false;
  }
  const control = splitCacheDirectives(response.headers.get("Cache-Control") || "");
  const pragma = splitCacheDirectives(response.headers.get("Pragma") || "");
  const vary = response.headers.get("Vary") || "";
  if (
    !control ||
    !pragma ||
    pragma.some((directive) => /^no-cache$/i.test(directive)) ||
    /(?:^|,)\s*(?:\*|cookie|authorization|x-openclaw-gateway-authorization)\s*(?:,|$)/i.test(vary)
  ) {
    return false;
  }
  let maxAge;
  let staleWhileRevalidate = false;
  for (const directive of control) {
    if (/^no-store(?:\s|=|$)|^no-cache$/i.test(directive)) {
      return false;
    }
    maxAge ??= /^max-age\s*=\s*"?(\d+)"?$/i.exec(directive);
    staleWhileRevalidate ||= /^stale-while-revalidate\s*=\s*"?0*[1-9]\d*"?$/i.test(directive);
  }
  // A browser can serve a stale 404 while it revalidates. For fresh entries
  // max-age takes precedence over Expires, then the cache can use Last-Modified.
  const expires = response.headers.get("Expires");
  // A fresh entry can expire before fetch resumes. Compare against the start
  // of the lookup and the server's Date so a fast server clock can't extend it.
  const servedAt = Date.parse(response.headers.get("Date") || "") || 0;
  const reusable = maxAge
    ? Number(maxAge[1]) > 0
    : expires !== null
      ? Date.parse(expires) > Math.max(requestedAt, servedAt)
      : response.headers.has("Last-Modified");
  if (!reusable && !staleWhileRevalidate) {
    return false;
  }
  const matches = (asset) => asset.path === path;
  return OFFLINE_BOOT.assets.some(matches) || OFFLINE_BOOT.deferredAssets.some(matches);
}

async function fetchControlUiRequest(event, cacheable, bundlePath) {
  const { request, clientId } = event;
  try {
    // A different tab can repair the private HTTP copy during the client lookup,
    // even with a hard reload that bypasses this worker.
    const recovering =
      OFFLINE_BOOT &&
      bundlePath &&
      request.cache === "default" &&
      clientId &&
      (await isRecoveryWindow(clientId));
    const requestedAt = recovering ? Date.now() : 0;
    let response = await fetch(request);
    if (recovering && reusableBundleMiss(response, bundlePath, requestedAt)) {
      const refreshed = await fetch(request, {
        cache: "reload",
        referrer: request.referrer,
        referrerPolicy: request.referrerPolicy,
      }).catch(() => null);
      if (!refreshed) {
        await reportControlUiHttpFailure(event);
        return response;
      }
      void response.body?.cancel().catch(() => {});
      response = refreshed;
    }
    if (response.status === 401) {
      await reportControlUiHttpFailure(event);
    }
    if (cacheable && cacheableResponse(response)) {
      const clone = response.clone();
      event.waitUntil(
        caches
          .open(CACHE_NAME)
          .then((cache) => cache.put(request.url, clone))
          .catch(() => {}),
      );
    }
    return response;
  } catch {
    await reportControlUiHttpFailure(event);
    return Response.error();
  }
}

async function matchControlUiAsset(request, currentVersion) {
  try {
    if (currentVersion) {
      const current = await caches.match(request.url, { cacheName: CACHE_NAME });
      if (current && cacheableResponse(current)) {
        return current;
      }
    }
    for (const name of await completeCacheNames()) {
      if (name === CACHE_NAME) {
        continue;
      }
      const cached = await caches.match(request.url, { cacheName: name });
      if (cached && cacheableResponse(cached)) {
        return cached;
      }
    }
  } catch {}
  return undefined;
}

const PARTIAL_OR_CONDITIONAL_HEADERS = [
  "If-Modified-Since",
  "If-None-Match",
  "If-Unmodified-Since",
  "If-Match",
  "If-Range",
  "Range",
];

function isVersionedPublicAsset(url, pathname) {
  return (
    OFFLINE_BOOT?.publicAssets.includes(pathname.slice(1)) &&
    url.search === `?v=${encodeURIComponent(OFFLINE_BOOT.publicAssetVersion)}`
  );
}

async function fetchChatNavigation(request, url, signal = request.signal) {
  const entry = new URL(`${SCOPE_PATH}__openclaw__/session-entry`, SCOPE_URL);
  entry.searchParams.set("path", url.pathname + url.search);
  try {
    const response = await fetch(entry.href, {
      credentials: "same-origin",
      redirect: "manual",
      cache: "no-store",
      signal,
    });
    if (response.status === 200 && response.headers.get("X-OpenClaw-Session-Entry") === "1") {
      return response;
    }
  } catch {}
  const response = await fetch(request, { signal });
  return isHttpSignIn(response) ? Response.redirect(entry.href) : response;
}

async function fetchNavigation(request, url, sessionEntry, waitUntil) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), NAVIGATION_TIMEOUT_MS);
  const startedAt = Date.now();
  const route = controlUiNavigationRoute(url);
  let waiting = true;
  let savedPageTimeout;
  if (!sessionEntry && route && !url.searchParams.has("offset") && !earlyOpenRetiring) {
    savedPageTimeout = setTimeout(() => {
      void readEarlyOpen().then((early) => {
        if (
          waiting &&
          !earlyOpenRetiring &&
          early &&
          early.paths.includes(route) &&
          early.waitMs < NAVIGATION_TIMEOUT_MS
        ) {
          const remaining = startedAt + early.waitMs - Date.now();
          if (remaining <= 0) {
            controller.abort();
          } else {
            savedPageTimeout = setTimeout(() => controller.abort(), remaining);
          }
        }
      });
    }, 0);
  }
  try {
    const response = await (sessionEntry
      ? fetchChatNavigation(request, url, controller.signal)
      : fetch(request, { signal: controller.signal }));
    if (isHttpSignIn(response)) {
      waitUntil(retireEarlyOpen());
      url.searchParams.set(NATIVE_AUTH_PARAM, "1");
      return Response.redirect(url.href);
    }
    if (response.type === "opaqueredirect") {
      waitUntil(retireEarlyOpen());
    }
    if (response.status >= 500) {
      return matchOfflineShell(response);
    }
    return response;
  } catch {
    return matchOfflineShell();
  } finally {
    waiting = false;
    clearTimeout(timeout);
    clearTimeout(savedPageTimeout);
  }
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") {
    return;
  }
  const url = new URL(event.request.url);
  const pathname = controlUiPathname(url);
  if (pathname === null) {
    return;
  }

  if (event.request.mode === "navigate") {
    if (url.searchParams.has(NATIVE_AUTH_PARAM)) {
      return;
    }
    const navigationKeys = url.searchParams.getAll("__openclawSessionKey");
    const composerFocus = url.searchParams.getAll("__openclawComposerFocus");
    const sessionEntry =
      new URL(self.location.href).searchParams.get("session-entry") === "1" &&
      pathname.startsWith("/chat/") &&
      pathname !== "/chat/" &&
      navigationKeys.length <= 1 &&
      navigationKeys.every((key) => {
        if (!key.trim()) {
          return false;
        }
        for (let index = 0; index < key.length; index += 1) {
          const code = key.charCodeAt(index);
          if (code <= 0x1f || code === 0x7f) {
            return false;
          }
        }
        return true;
      }) &&
      composerFocus.length <= 1 &&
      composerFocus.every((value) => value === "1") &&
      [...url.searchParams.keys()].every(
        (key) =>
          key === "dashboard" ||
          key === "draft" ||
          key === "message" ||
          key === "transcript" ||
          key === "openclaw_mount_recovery" ||
          key === "__openclawSessionFacePreference" ||
          key === "__openclawSessionKey" ||
          key === "__openclawComposerFocus",
      );
    if (sessionEntry || controlUiNavigationRoute(url)) {
      respondToControlUiRequest(event, () =>
        fetchNavigation(event.request, url, sessionEntry, (pending) => event.waitUntil(pending)),
      );
    }
    return;
  }

  if (
    url.pathname === "/healthz" &&
    !url.search &&
    event.request.destination === "" &&
    event.request.cache === "no-store" &&
    event.request.credentials === "same-origin" &&
    event.request.redirect === "error" &&
    event.request.headers.get("X-OpenClaw-Reachability-Probe") === "1" &&
    event.request.headers.get("X-OpenClaw-Reachability-Probe-Page") === "1"
  ) {
    pauseBackgroundDownloads();
    foregroundSettledAt = Date.now();
    return;
  }

  const hashedAsset =
    /^\/assets\/[^/]+-[\w-]{8,}\.(?:js|css|webp|png|svg|woff2)$/u.test(pathname) && !url.search;
  const publicAsset =
    OFFLINE_BOOT?.publicAssets.includes(pathname.slice(1)) && /^\?v=[^&]+$/u.test(url.search);
  const permitsCache =
    (hashedAsset || publicAsset) &&
    !event.request.headers.has("Authorization") &&
    !event.request.headers.has("X-OpenClaw-Gateway-Authorization") &&
    event.request.cache !== "no-store" &&
    !PARTIAL_OR_CONDITIONAL_HEADERS.some((header) => event.request.headers.has(header));

  respondToControlUiRequest(event, async () => {
    const cacheable = permitsCache && (hashedAsset || isVersionedPublicAsset(url, pathname));
    // A reload asks for the file from the network, which also replaces the browser's own copy.
    const cached =
      permitsCache && event.request.cache !== "reload"
        ? await matchControlUiAsset(event.request, cacheable)
        : undefined;
    const bundlePath =
      cacheable && /\.(?:js|css)$/u.test(pathname) ? pathname.slice(1) + url.search : undefined;
    return cached || fetchControlUiRequest(event, cacheable, bundlePath);
  });
});

self.addEventListener("push", (event) => {
  if (!event.data) {
    return;
  }

  let data;
  try {
    data = event.data.json();
  } catch {
    data = { title: "OpenClaw", body: event.data.text() };
  }

  const options = {
    body: data.body || "",
    icon:
      typeof data.icon === "string" &&
      data.icon.length <= 2400 &&
      /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(data.icon)
        ? data.icon
        : "./apple-touch-icon.png",
    badge: "./favicon-32.png",
    tag: data.tag || "openclaw-notification",
    renotify: data.renotify === true,
    silent: false,
    data: {
      url: data.url || self.registration.scope,
      explicitUrl: Boolean(data.url),
      ...(data.ordinaryQuestion === true
        ? { ordinaryQuestion: true, vapidPublicKey: data.vapidPublicKey }
        : {}),
    },
  };

  event.waitUntil(
    self.registration.showNotification(data.title || "OpenClaw", options).then(async () => {
      if (data.ordinaryQuestion !== true) {
        return;
      }
      const clients = await self.clients.matchAll({ type: "window" });
      for (const client of clients) {
        client.postMessage({ type: "openclaw:question-notification" }, []);
      }
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const scopeNavigationBase = new URL(SCOPE_PATH, SCOPE_URL);
  const notificationUrl = event.notification.data?.url;
  const hasExplicitTarget =
    event.notification.data?.explicitUrl ?? Boolean(notificationUrl && notificationUrl !== "./");
  let targetUrl = SCOPE_URL;
  try {
    const requestedUrl = new URL(
      (hasExplicitTarget ? notificationUrl : undefined) || SCOPE_URL.href,
      scopeNavigationBase,
    );
    if (controlUiPathname(requestedUrl) !== null) {
      targetUrl = requestedUrl;
    }
  } catch {}
  const targetPathname = controlUiPathname(targetUrl);
  const targetIsDocument = targetPathname !== null && isControlUiDocumentPathname(targetPathname);

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      let targetClient;
      let targetClientRank = -1;
      for (const client of clients) {
        let clientUrl;
        try {
          clientUrl = new URL(client.url);
        } catch {
          continue;
        }

        if (controlUiPathname(clientUrl) === null) {
          continue;
        }
        if (!hasExplicitTarget) {
          try {
            return await client.focus();
          } catch {
            continue;
          }
        }

        const clientRank =
          clientUrl.href === targetUrl.href
            ? 3
            : clientUrl.pathname === targetUrl.pathname
              ? clientUrl.search === targetUrl.search
                ? 2
                : 1
              : 0;
        if (targetIsDocument && clientRank === 0) {
          continue;
        }
        if (clientRank > targetClientRank) {
          targetClient = client;
          targetClientRank = clientRank;
          if (clientRank === 3) {
            break;
          }
        }
      }

      if (!targetClient) {
        return self.clients.openWindow(targetUrl.href);
      }

      return targetClient
        .navigate(targetUrl.href)
        .then((navigatedClient) => (navigatedClient ?? targetClient).focus())
        .catch(() => self.clients.openWindow(targetUrl.href));
    }),
  );
});
