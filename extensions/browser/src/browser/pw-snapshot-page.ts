import { parseFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { Frame, Page } from "playwright-core";
import {
  assertBrowserFramesAllowed,
  type BrowserNavigationPolicyOptions,
  withBrowserNavigationPolicy,
} from "./navigation-guard.js";
import { getPageForTargetId, assertPageNavigationCompletedSafely } from "./pw-session.js";
import type { SnapshotUrlEntry } from "./snapshot-urls.js";

export function resolveSnapshotTimeoutMs(timeoutMs: number | undefined): number {
  const captureMs = resolveTimeoutMs("plugin.browser.snapshot", 5_000);
  return Math.max(
    resolveTimeoutMs("plugin.browser.snapshot.min", Math.min(500, captureMs)),
    Math.min(
      resolveTimeoutMs("plugin.browser.snapshot.max", Math.max(60_000, captureMs)),
      Math.floor(parseFiniteNumber(timeoutMs) ?? captureMs),
    ),
  );
}

export async function collectSnapshotUrls(
  page: Page | Frame,
  maskedRefs?: ReadonlySet<string>,
  deadline?: number,
): Promise<SnapshotUrlEntry[]> {
  // The AI appendix covers the main document only. Resolve its captured refs
  // to actual elements so duplicate destinations and decorated text cannot alias.
  const handles = await Promise.all(
    Array.from(maskedRefs ?? [])
      .filter((ref) => !ref.startsWith("f"))
      .map((ref) =>
        page
          .locator(`aria-ref=${ref}`)
          .elementHandle({
            timeout:
              deadline === undefined
                ? resolveTimeoutMs("plugin.browser.snapshot.element", 1000)
                : Math.max(1, Math.ceil(deadline - performance.now())),
          })
          .catch(() => null),
      ),
  );
  try {
    if (handles.includes(null)) {
      return [];
    }
    const urls = await page
      .evaluate((masked) => {
        const anchors = new Set<Element | null>(masked);
        const seen = new Set<string>();
        const out: SnapshotUrlEntry[] = [];
        for (const anchor of document.querySelectorAll("a[href]")) {
          const href = anchor instanceof HTMLAnchorElement ? anchor.href : "";
          if (!href || seen.has(href)) {
            continue;
          }
          const ariaLabel = anchor.getAttribute("aria-label")?.trim().slice(0, 121);
          const text =
            (anchor.textContent || ariaLabel || "").replace(/\s+/g, " ").trim().slice(0, 121) ||
            href;
          seen.add(href);
          out.push({ text, url: href, ariaLabel, masked: anchors.has(anchor) });
          if (out.length >= 100) {
            break;
          }
        }
        return out;
      }, handles)
      .catch(() => []);
    return Array.isArray(urls) ? urls : [];
  } finally {
    await Promise.all(
      handles.filter((handle) => handle !== null).map((handle) => handle.dispose().catch(() => {})),
    );
  }
}

export async function prepareSnapshotPageViaPlaywright(
  opts: {
    cdpUrl: string;
    cdpPolicy: SsrFPolicy;
    targetId?: string;
    signal?: AbortSignal;
    spansFrames?: boolean;
  } & BrowserNavigationPolicyOptions,
): Promise<Page> {
  const page = await getPageForTargetId(opts);
  if (opts.ssrfPolicy || opts.browserProxyMode) {
    const policy = withBrowserNavigationPolicy(opts.ssrfPolicy, opts);
    const signal = opts.signal ? { signal: opts.signal } : {};
    await assertPageNavigationCompletedSafely({
      cdpUrl: opts.cdpUrl,
      page,
      response: null,
      ...policy,
      ...signal,
      targetId: opts.targetId,
    });
    if (opts.spansFrames) {
      await assertBrowserFramesAllowed({
        urls: page
          .frames()
          .filter((frame) => frame !== page.mainFrame())
          .map((frame) => frame.url()),
        ...policy,
        ...signal,
      });
    }
  }
  return page;
}

export async function withSnapshotFrameGuard<T>(opts: {
  page: Page;
  frame?: Frame;
  signal?: AbortSignal;
  deadlineMs?: number;
  assertCurrent?: () => void;
  run: (assertCurrent: () => void) => Promise<T>;
}): Promise<T> {
  let frameCurrent = true;
  const onFrameChanged = (frame: Frame) => {
    if (!opts.frame || frame === opts.frame) {
      frameCurrent = false;
    }
  };
  opts.page.on("framenavigated", onFrameChanged);
  opts.page.on("framedetached", onFrameChanged);
  const assertCurrent = () => {
    opts.signal?.throwIfAborted();
    opts.assertCurrent?.();
    if (!frameCurrent) {
      throw new Error("Frame changed while its browser snapshot was being captured; retry.");
    }
    if (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs) {
      throw new Error("Browser snapshot capture timed out.");
    }
  };
  try {
    assertCurrent();
    return await opts.run(assertCurrent);
  } finally {
    frameCurrent = false;
    opts.page.off("framenavigated", onFrameChanged);
    opts.page.off("framedetached", onFrameChanged);
  }
}
