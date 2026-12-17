import { parseFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { Frame, Page } from "playwright-core";
import { PRIVATE_INPUT_TYPES } from "../browser-tool-action-facts.js";
import { assertBrowserFramesAllowed } from "./navigation-guard.js";
import { getPageForTargetId, assertPageNavigationCompletedSafely } from "./pw-session.js";
import { getBrowserRequestScope } from "./request-scope.js";
import type { SnapshotUrlEntry } from "./snapshot-urls.js";

export function resolveSnapshotTimeoutMs(timeoutMs: number | undefined): number {
  return Math.max(500, Math.min(60_000, Math.floor(parseFiniteNumber(timeoutMs) ?? 5_000)));
}

export async function collectSnapshotUrls(page: Page | Frame): Promise<SnapshotUrlEntry[]> {
  const urls = await page
    .evaluate(() => {
      const seen = new Set<string>();
      const out: SnapshotUrlEntry[] = [];
      for (const anchor of document.querySelectorAll("a[href]")) {
        const href = anchor instanceof HTMLAnchorElement ? anchor.href : "";
        if (!href || seen.has(href)) {
          continue;
        }
        const text =
          (anchor.textContent || anchor.getAttribute("aria-label") || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 121) || href;
        seen.add(href);
        out.push({ text, url: href });
        if (out.length >= 100) {
          break;
        }
      }
      return out;
    })
    .catch(() => []);
  return Array.isArray(urls)
    ? urls.map((entry) => {
        entry.text = truncateUtf16Safe(entry.text, 120) || entry.url;
        return entry;
      })
    : [];
}

export async function prepareSnapshotPageViaPlaywright(opts: {
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  targetId?: string;
  ssrfPolicy?: SsrFPolicy;
  spansFrames?: boolean;
}): Promise<Page> {
  const page = await getPageForTargetId(opts);
  if (opts.ssrfPolicy) {
    await assertPageNavigationCompletedSafely({
      cdpUrl: opts.cdpUrl,
      page,
      response: null,
      ssrfPolicy: opts.ssrfPolicy,
      targetId: opts.targetId,
    });
    if (opts.spansFrames) {
      await assertBrowserFramesAllowed({
        urls: page
          .frames()
          .filter((frame) => frame !== page.mainFrame())
          .map((frame) => frame.url()),
        ssrfPolicy: opts.ssrfPolicy,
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
    const result = await opts.run(assertCurrent);
    const observation = getBrowserRequestScope()?.observed;
    if (
      (observation?.signInForm === "check" || observation?.signInForm === "probe") &&
      (!opts.frame || opts.frame === opts.page.mainFrame())
    ) {
      assertCurrent();
      const area =
        ':is(main, [role="main"], article, dialog, [role="dialog"], body:not(:has(main, [role="main"]))):not(:has(article:visible))';
      const form = 'form:not(:has(input[autocomplete~="new-password"]))';
      const authentication = `${area} ${form}:has(input:is([type="password"], [autocomplete~="current-password"], [autocomplete~="one-time-code"], [autocomplete~="username"]):visible)`;
      const login = opts.page
        .locator(
          observation.signInForm === "probe"
            ? authentication
            : `${authentication}, ${area}:has(:is(h1,h2,[role="heading"]):visible) ${form}[method="post" i]:only-of-type:has(input:is([type="email"],[type="tel"]):visible)`,
        )
        .first();
      observation.signInForm = await login.isVisible().catch(() => false);
      if (observation.signInForm) {
        const types = await login
          .locator('input:visible:not(:disabled,[type="hidden"],[type="submit"],[type="checkbox"])')
          .evaluateAll((elements) =>
            elements.map((element) =>
              element instanceof HTMLInputElement
                ? element.autocomplete === "one-time-code"
                  ? "one-time-code"
                  : element.type
                : "",
            ),
          )
          .catch(() => []);
        if (
          types.length &&
          types.every(
            (type) =>
              type === "one-time-code" || PRIVATE_INPUT_TYPES.some((allowed) => allowed === type),
          )
        ) {
          observation.inputTypes = types;
        }
      }
      assertCurrent();
    }
    return result;
  } finally {
    frameCurrent = false;
    opts.page.off("framenavigated", onFrameChanged);
    opts.page.off("framedetached", onFrameChanged);
  }
}
