import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { raceWithTimeout, sleepWithAbort } from "@openclaw/retry";
import { CONTROL_UI_BUILD_INFO } from "../build-info.ts";
import { configuredUiDevGateway } from "../dev-gateway.ts";
import { t } from "../i18n/index.ts";
import { listen } from "../lib/reactive/listener.ts";
import { resolveUiTimeoutMs } from "../lib/ui-timeouts.ts";
import { getSafeSessionStorage } from "../local-storage.ts";
import {
  getPendingBrowserAuthCheck,
  reportBrowserAccessDenied,
  subscribeBrowserAuthRestored,
} from "./browser-http.ts";
import { resolveControlUiPaths } from "./browser.ts";
import { canReloadControlUiDocument } from "./document-reload-guard.ts";
import { trackForegroundActivity } from "./foreground-activity.ts";

const RELOAD_GUARD_STORAGE_KEY = "openclaw.controlUi.staleChunkReloadBuildId";
const RENDER_RELOAD_STORAGE_KEY = "openclaw.controlUi.renderErrorReloadAttempted";
const ATTEMPT_COOLDOWN_MS = 5_000;
const DOCUMENT_PROBE_TIMEOUT_MS = 10_000;
const BUILD_RELOAD_JITTER_MS = 2_000;
const RELOAD_GUARD_WINDOW_MS = 30_000;

const MODULE_IMPORT_ERROR_PATTERN =
  /importing a module script failed|failed to fetch dynamically imported module|error loading dynamically imported module|unable to preload css/i;

type StaleChunkReloadDeps = {
  buildId?: string;
  reloadOnce?: boolean;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  reload?: () => void;
  canReload?: () => boolean;
  preloadError?: Error;
};

type RecoveryState = {
  buildId: string | null;
  attemptedAt?: number;
  pending?: Promise<boolean>;
  controller?: AbortController;
  checkServingBuild?: boolean;
};

const recoveryByStorage = new WeakMap<object, RecoveryState>();
const optionalImportFailures = new WeakSet<Error>();
const unavailableStorage = {};
let importReachability: Promise<boolean> | undefined;
let inFlightDocumentProbe: Promise<{ sameBuild: boolean } | null> | null = null;
let failedAssets: PerformanceObserver | undefined;
const failedAssetUrls = new Set<string>();
let assetRefresh: Promise<void> = Promise.resolve();

export function isStaleChunkImportError(error: unknown): error is Error {
  return error instanceof Error && MODULE_IMPORT_ERROR_PATTERN.test(error.message);
}

export function ignoreOptionalImportFailure(error: unknown): void {
  if (isStaleChunkImportError(error)) {
    optionalImportFailures.add(error);
  }
}

function waitForImportReachability(): Promise<boolean> {
  return (importReachability ??= waitForReachableControlUiDocument(
    { timeoutMs: Infinity },
    () => true,
  ).finally(() => {
    importReachability = undefined;
  }));
}

export async function retryControlUiImport<T>(
  load: () => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await trackForegroundActivity(Promise.resolve(load()));
  } catch (error) {
    return retryFailedControlUiImport(error, load, signal);
  }
}

export async function retryFailedControlUiImport<T>(
  error: unknown,
  load: () => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!isStaleChunkImportError(error)) {
    throw error;
  }
  await waitForImportReachability();
  signal?.throwIfAborted();
  if (/unable to preload css/i.test(error.message)) {
    throw error;
  }
  return trackForegroundActivity(Promise.resolve(load()));
}

export function reloadControlUiDocument(url = new URL(window.location.href)): void {
  url.searchParams.set("openclaw_mount_recovery", String(Date.now()));
  window.location.replace(url.href);
}

function controlUiDocumentUrl(): string {
  const url = new URL(window.location.href);
  const [routeBasePath, resourceBasePath] = resolveControlUiPaths(url.pathname);
  const documentBasePath = configuredUiDevGateway() ? routeBasePath : resourceBasePath;
  url.pathname = `${documentBasePath}/index.html`;
  url.search = "";
  url.hash = "";
  return url.href;
}

function probeControlUiDocument(timeoutMs: number): Promise<{ sameBuild: boolean } | null> {
  if (inFlightDocumentProbe) {
    return inFlightDocumentProbe;
  }
  inFlightDocumentProbe = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(controlUiDocumentUrl(), {
        cache: "no-store",
        headers: { "X-OpenClaw-Reachability-Probe": "1" },
        redirect: "manual",
        signal: controller.signal,
      });
      if (
        response.type === "opaqueredirect" ||
        response.status === 401 ||
        response.status === 403
      ) {
        reportBrowserAccessDenied();
        return null;
      }
      if (!response.ok) {
        return null;
      }
      const encoded = /globalThis\.OPENCLAW_CONTROL_UI_BUILD_INFO=(.*?);<\/script>/u.exec(
        await response.text(),
      )?.[1];
      const buildInfo: unknown = encoded ? JSON.parse(encoded) : null;
      return {
        sameBuild: isRecord(buildInfo) && buildInfo.buildId === CONTROL_UI_BUILD_INFO.buildId,
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  })().finally(() => {
    inFlightDocumentProbe = null;
  });
  return inFlightDocumentProbe;
}

function persistGuardBuildId(
  storage: Pick<Storage, "getItem" | "setItem"> | null,
  buildId: string,
): boolean {
  if (!storage) {
    return false;
  }
  try {
    storage.setItem(RELOAD_GUARD_STORAGE_KEY, JSON.stringify({ buildId, at: Date.now() }));
    return true;
  } catch {
    return false;
  }
}

export async function scheduleStaleChunkReload(deps: StaleChunkReloadDeps = {}): Promise<boolean> {
  const pendingAuth = deps.reloadOnce ? getPendingBrowserAuthCheck() : undefined;
  if (pendingAuth) {
    await pendingAuth;
  }
  if (deps.canReload?.() === false || !canReloadControlUiDocument()) {
    return false;
  }
  const storage = deps.storage === undefined ? getSafeSessionStorage() : deps.storage;
  const buildId = deps.buildId ?? CONTROL_UI_BUILD_INFO.buildId;
  let guardDelayMs = 0;
  try {
    const guard = JSON.parse(storage?.getItem(RELOAD_GUARD_STORAGE_KEY) ?? "null");
    if (
      deps.reloadOnce &&
      (guard?.buildId === buildId ||
        (typeof guard?.at === "number" && Date.now() - guard.at < 60_000))
    ) {
      return false;
    }
    if (guard?.buildId === buildId && typeof guard.at === "number") {
      guardDelayMs = Math.max(0, guard.at + RELOAD_GUARD_WINDOW_MS - Date.now());
    }
  } catch {}
  const now = Date.now();
  const storageIdentity = storage ?? unavailableStorage;
  let recovery = recoveryByStorage.get(storageIdentity);
  if (recovery?.buildId === null) {
    return false;
  }
  if (deps.buildId === undefined && recovery?.pending && recovery.buildId !== buildId) {
    return false;
  }
  const supersedesClassification = recovery?.checkServingBuild && !deps.preloadError;
  if (
    recovery?.buildId === buildId &&
    !recovery.pending &&
    !supersedesClassification &&
    recovery.attemptedAt !== undefined &&
    now - recovery.attemptedAt < ATTEMPT_COOLDOWN_MS
  ) {
    return false;
  }
  if (recovery?.buildId !== buildId || !recovery.pending || supersedesClassification) {
    recovery?.controller?.abort();
    const controller = new AbortController();
    const target: RecoveryState = {
      buildId,
      controller,
      checkServingBuild: Boolean(deps.preloadError),
    };
    recoveryByStorage.set(storageIdentity, target);
    const wait = () =>
      waitForReachableControlUiDocument(
        {
          timeoutMs: deps.buildId === undefined ? Infinity : undefined,
          preloadError: deps.preloadError,
        },
        () =>
          recoveryByStorage.get(storageIdentity) === target &&
          target.buildId === buildId &&
          canReloadControlUiDocument(),
        controller.signal,
      );
    const delayMs = Math.max(
      guardDelayMs,
      deps.buildId === undefined ? 0 : Math.floor(Math.random() * BUILD_RELOAD_JITTER_MS),
    );
    target.pending =
      delayMs > 0 ? sleepWithAbort(delayMs, controller.signal).then(wait, () => false) : wait();
    recovery = target;
  }
  let shouldReload;
  try {
    shouldReload = await recovery.pending;
  } finally {
    recovery.pending = undefined;
  }
  if (deps.preloadError && optionalImportFailures.has(deps.preloadError)) {
    return false;
  }
  recovery.attemptedAt = Date.now();
  const reload = deps.reload ?? reloadControlUiDocument;
  if (
    !shouldReload ||
    !canReloadControlUiDocument() ||
    deps.canReload?.() === false ||
    recoveryByStorage.get(storageIdentity) !== recovery ||
    recovery.buildId !== buildId ||
    !persistGuardBuildId(storage, buildId)
  ) {
    return false;
  }
  recovery.buildId = null;
  reload();
  return true;
}

export async function reloadAfterRenderErrorOnce(
  deps: Omit<StaleChunkReloadDeps, "buildId"> = {},
): Promise<boolean> {
  const storage = deps.storage === undefined ? getSafeSessionStorage() : deps.storage;
  if (!storage || deps.canReload?.() === false || !canReloadControlUiDocument()) {
    return false;
  }
  try {
    if (storage.getItem(RENDER_RELOAD_STORAGE_KEY) !== null) {
      return false;
    }
  } catch {
    return false;
  }
  if (!(await waitForReachableControlUiDocument({ timeoutMs: 0 }, () => true))) {
    return false;
  }
  if (deps.canReload?.() === false || !canReloadControlUiDocument()) {
    return false;
  }
  try {
    if (storage.getItem(RENDER_RELOAD_STORAGE_KEY) !== null) {
      return false;
    }
    storage.setItem(RENDER_RELOAD_STORAGE_KEY, "1");
  } catch {
    return false;
  }
  (deps.reload ?? reloadControlUiDocument)();
  return true;
}

const REACHABLE_WAIT_TIMEOUT_MS = 30_000;
const REACHABLE_WAIT_INTERVAL_MS = 1_000;

type ReachableReloadDeps = StaleChunkReloadDeps & {
  timeoutMs?: number;
};

async function waitForReachableControlUiDocument(
  deps: ReachableReloadDeps,
  isCurrent: () => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline =
    performance.now() +
    (deps.timeoutMs ?? resolveUiTimeoutMs("ui.document.reachability", REACHABLE_WAIT_TIMEOUT_MS));
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted || !isCurrent()) {
      return false;
    }
    const remaining = deadline - performance.now();
    if (attempt > 0 && remaining <= 0) {
      return false;
    }
    const probeMs = resolveUiTimeoutMs("ui.document.probe", DOCUMENT_PROBE_TIMEOUT_MS);
    const reachable = await raceWithTimeout(
      () => probeControlUiDocument(probeMs),
      remaining > 0 ? Math.min(remaining, probeMs) : probeMs,
      () => null,
    );
    if (signal?.aborted || !isCurrent()) {
      return false;
    }
    if (reachable) {
      await refreshFailedAssets();
      return !deps.preloadError || !reachable.sameBuild;
    }
    const remainingWait = deadline - performance.now();
    if (remainingWait <= 0) {
      return false;
    }
    if (Number.isFinite(deadline)) {
      await sleepWithAbort(Math.min(REACHABLE_WAIT_INTERVAL_MS, remainingWait), signal).catch(
        () => {},
      );
    } else {
      await waitForRecoverySignal(Math.min(1_000 * 2 ** Math.min(attempt, 4), 15_000), signal);
    }
  }
}

function refreshFailedAssets(): Promise<void> {
  for (const entry of failedAssets?.takeRecords() ?? []) {
    recordFailedAsset(entry);
  }
  const refreshes = Array.from(failedAssetUrls, async (url) => {
    const response = await fetch(url, {
      cache: "reload",
      signal: AbortSignal.timeout(
        resolveUiTimeoutMs("ui.asset.refresh", DOCUMENT_PROBE_TIMEOUT_MS),
      ),
    });
    await response.arrayBuffer();
  });
  failedAssetUrls.clear();
  assetRefresh = Promise.allSettled([assetRefresh, ...refreshes]).then(() => {});
  return assetRefresh;
}

function recordFailedAsset(entry: PerformanceEntry): void {
  // SAFETY: the observer subscribes only to "resource" entries.
  const resource = entry as PerformanceResourceTiming;
  const failedResponse =
    resource.responseStatus >= 400 && ["script", "link", "css"].includes(resource.initiatorType);
  const emptyWebKitImport =
    resource.responseStatus === undefined &&
    resource.initiatorType === "other" &&
    resource.transferSize === 0 &&
    resource.decodedBodySize === 0;
  if (!failedResponse && !emptyWebKitImport) {
    return;
  }
  const url = new URL(resource.name);
  if (
    url.origin === location.origin &&
    (failedResponse || (!url.search && /\/assets\/[^/]+-[\w-]{8,}\.js$/u.test(url.pathname)))
  ) {
    failedAssetUrls.add(resource.name);
  }
}

function waitForRecoverySignal(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      stopOnline();
      stopVisibility();
      stopAuthRestored();
      stopAbort?.();
      resolve();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        finish();
      }
    };
    const timer = setTimeout(finish, delayMs);
    const stopOnline = listen(window, "online", finish);
    const stopVisibility = listen(document, "visibilitychange", onVisibility);
    const stopAuthRestored = subscribeBrowserAuthRestored(finish);
    const stopAbort = signal && listen(signal, "abort", finish, { once: true });
    if (signal?.aborted) {
      finish();
    }
  });
}

export function cancelStaleChunkRecovery(
  storage: Pick<Storage, "getItem" | "setItem"> | null = getSafeSessionStorage(),
): void {
  const storageIdentity = storage ?? unavailableStorage;
  const recovery = recoveryByStorage.get(storageIdentity);
  if (recovery?.pending && recovery.buildId === CONTROL_UI_BUILD_INFO.buildId) {
    recovery.controller?.abort();
    recoveryByStorage.delete(storageIdentity);
  }
}

export async function retryStaleChunkReloadWhenReachable(
  deps: ReachableReloadDeps = {},
): Promise<boolean> {
  const storage = deps.storage === undefined ? getSafeSessionStorage() : deps.storage;
  const storageIdentity = storage ?? unavailableStorage;
  if (
    !(await waitForReachableControlUiDocument(
      deps,
      () => deps.canReload?.() !== false && canReloadControlUiDocument(true),
    )) ||
    deps.canReload?.() === false ||
    !canReloadControlUiDocument(true)
  ) {
    return false;
  }
  const reload = deps.reload ?? reloadControlUiDocument;
  const recovery = recoveryByStorage.get(storageIdentity) ?? {
    buildId: CONTROL_UI_BUILD_INFO.buildId,
    attemptedAt: Date.now(),
  };
  recoveryByStorage.set(storageIdentity, recovery);
  const buildId = recovery.buildId;
  if (buildId === null) {
    return false;
  }
  recovery.buildId = null;
  persistGuardBuildId(storage, buildId);
  reload();
  return true;
}

export function installStaleChunkReloadListener(): () => void {
  let active = true;
  try {
    failedAssets = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        recordFailedAsset(entry);
      }
    });
    failedAssets.observe({ type: "resource", buffered: true });
  } catch {}
  const stop = listen(window, "vite:preloadError", (event: Event & { payload?: unknown }) => {
    const error = event.payload;
    if (isStaleChunkImportError(error)) {
      void scheduleStaleChunkReload({ preloadError: error, canReload: () => active });
    }
  });
  return () => {
    active = false;
    failedAssets?.disconnect();
    failedAssets = undefined;
    stop();
  };
}

export function installMissingStylesheetRecovery(): () => void {
  let banner: HTMLDivElement | null = null;
  let stopLoad: (() => void) | undefined;

  function checkStylesheet() {
    if (
      getComputedStyle(document.documentElement).getPropertyValue("--openclaw-css-ok").trim() ===
      "1"
    ) {
      return;
    }
    banner = document.createElement("div");
    banner.role = "alert";
    banner.id = "openclaw-style-error";
    const reloadButton = document.createElement("button");
    reloadButton.textContent = t("common.reload");
    listen(reloadButton, "click", () => void retryStaleChunkReloadWhenReachable({ timeoutMs: 0 }));
    banner.append(t("lazyView.stylesFailed"), " ", reloadButton);
    document.body.append(banner);
    void scheduleStaleChunkReload();
  }

  if (document.readyState === "complete") {
    checkStylesheet();
  } else {
    stopLoad = listen(window, "load", checkStylesheet, { once: true });
  }

  return () => {
    stopLoad?.();
    banner?.remove();
    banner = null;
  };
}
