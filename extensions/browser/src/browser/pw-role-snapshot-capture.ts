import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import type { Frame } from "playwright-core";
import { snapshotRoleViaCdpSession } from "./cdp-role-snapshot.js";
import {
  buildRoleSnapshotFromAiSnapshot,
  finalizeRoleSnapshot,
  prefixMainFrameAiRefs,
  redactAiSnapshotFieldValues,
  type RoleSnapshotIdentityMode,
  type RoleSnapshotOptions,
  type RoleSnapshotResult,
  type RoleRefMap,
} from "./pw-role-snapshot.js";
import { storeRoleRefsForTarget } from "./pw-session.js";
import {
  markBackendDomRefsOnPage,
  withPageScopedCdpClient,
  withCdpSnapshotRoot,
} from "./pw-session.page-cdp.js";
import {
  collectSnapshotUrls,
  prepareSnapshotPageViaPlaywright,
  resolveSnapshotTimeoutMs,
  withSnapshotFrameGuard,
} from "./pw-snapshot-page.js";
import { isSensitiveFieldDescriptor } from "./sensitive-field-values.js";
import type { AssignSnapshotRef } from "./snapshot-refs.js";
import { appendSnapshotUrls } from "./snapshot-urls.js";

export async function snapshotRoleViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  selector?: string;
  frameSelector?: string;
  assignRef?: AssignSnapshotRef;
  refsMode?: "role" | "aria";
  options?: RoleSnapshotOptions;
  urls?: boolean;
  maxChars?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  ssrfPolicy?: SsrFPolicy;
  delta?: { mode: RoleSnapshotIdentityMode; previousKeys?: ReadonlySet<string> };
}): Promise<RoleSnapshotResult> {
  const page = await prepareSnapshotPageViaPlaywright({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
    // Only the page-wide aria capture reads frames beyond the main document.
    spansFrames: opts.refsMode === "aria",
  });

  async function finalizeRoleSnapshotViaPlaywright(params: {
    frameSelector?: string;
    frame?: Frame;
    assertCurrent: () => void;
    mode: "aria" | "role";
    built: { snapshot: string; refs: RoleRefMap };
    urls?: boolean;
  }): Promise<RoleSnapshotResult> {
    const { cdpUrl, targetId, maxChars, delta } = opts;
    const snapshot = params.urls
      ? appendSnapshotUrls(params.built.snapshot, await collectSnapshotUrls(params.frame ?? page))
      : params.built.snapshot;
    params.assertCurrent();
    const finalized = finalizeRoleSnapshot({
      snapshot,
      refs: params.built.refs,
      maxChars,
      delta,
    });
    storeRoleRefsForTarget({
      page,
      cdpUrl,
      targetId,
      refs: finalized.refs,
      ...(params.frameSelector ? { frameSelector: params.frameSelector } : {}),
      ...(params.frame ? { frame: params.frame } : {}),
      mode: params.mode,
    });
    return finalized;
  }

  const ariaSnapshotTimeout = resolveSnapshotTimeoutMs(opts.timeoutMs);
  const captureDeadline = performance.now() + ariaSnapshotTimeout;

  if (opts.refsMode === "aria") {
    if (normalizeOptionalString(opts.selector) || normalizeOptionalString(opts.frameSelector)) {
      throw new Error("refs=aria does not support selector/frame snapshots yet.");
    }
    return await withSnapshotFrameGuard({
      page,
      signal: opts.signal,
      deadlineMs: captureDeadline,
      run: async (assertCurrent) => {
        const redacted = await redactAiSnapshotFieldValues(
          await page.ariaSnapshot({
            mode: "ai",
            timeout: ariaSnapshotTimeout,
          }),
          async (ref) => {
            const field = await page
              .locator(`aria-ref=${ref}`)
              .evaluate(
                (element) => ({
                  tagName: element.tagName,
                  type: element.getAttribute("type"),
                  autocomplete: element.getAttribute("autocomplete"),
                }),
                undefined,
                { timeout: Math.max(1, Math.ceil(captureDeadline - performance.now())) },
              )
              .catch(() => null);
            // A field that cannot be resolved before the capture deadline stays masked.
            return !field || isSensitiveFieldDescriptor(field);
          },
        );
        const snapshot = prefixMainFrameAiRefs(redacted);
        const built = buildRoleSnapshotFromAiSnapshot(snapshot, opts.options);
        if (opts.options === undefined) {
          built.snapshot = snapshot;
        }
        return await finalizeRoleSnapshotViaPlaywright({
          assertCurrent,
          built,
          mode: "aria",
          urls: opts.urls,
        });
      },
    });
  }

  const { assignRef } = opts;
  const frameSelector = normalizeOptionalString(opts.frameSelector) ?? "";
  const selector = normalizeOptionalString(opts.selector) ?? "";
  const frameElement = frameSelector
    ? await page.locator(frameSelector).elementHandle({ timeout: ariaSnapshotTimeout })
    : undefined;
  let frame: Frame | undefined;
  if (frameElement) {
    try {
      frame = (await frameElement.contentFrame()) ?? undefined;
    } finally {
      await frameElement.dispose();
    }
  }
  if (frameSelector && !frame) {
    throw new Error("Frame was unavailable while its browser snapshot was being captured.");
  }
  return await withSnapshotFrameGuard({
    page,
    frame: frame ?? page.mainFrame(),
    signal: opts.signal,
    deadlineMs: captureDeadline,
    run: async (assertCurrent) => {
      const snapshotScope = frame ?? page;
      const locator = snapshotScope.locator(selector || ":root");
      // Count has no timeout; both capture stages share one budget before refs are published.
      const selectorMatched =
        !selector ||
        (await withTimeout(locator.count(), ariaSnapshotTimeout, "Role snapshot selector")) > 0;
      if (!selectorMatched) {
        return await finalizeRoleSnapshotViaPlaywright({
          frameSelector: frameSelector || undefined,
          frame,
          assertCurrent,
          built: {
            snapshot: opts.options?.interactive ? "(no interactive elements)" : "(empty)",
            refs: {},
          },
          mode: "role",
          urls: false,
        });
      }
      const remaining = () => {
        assertCurrent();
        return Math.max(1, Math.ceil(captureDeadline - performance.now()));
      };
      const root = await locator.elementHandle({ timeout: remaining() });
      if (!root) {
        throw new Error("Snapshot root changed before native capture; retry.");
      }
      let result: Awaited<ReturnType<typeof snapshotRoleViaCdpSession>>;
      let captureOwnsRoot = false;
      try {
        result = await withPageScopedCdpClient({
          page,
          frame,
          timeoutMs: remaining(),
          fn: async (send) => {
            assertCurrent();
            captureOwnsRoot = true;
            try {
              return await withCdpSnapshotRoot({
                root,
                send,
                run: async (rootBackendNodeId) => {
                  const captured = await snapshotRoleViaCdpSession({
                    send,
                    rootBackendNodeId,
                    assignRef: assignRef && frame ? (prefix) => assignRef(prefix) : assignRef,
                    options: opts.options,
                    urlEntries: opts.urls ? await collectSnapshotUrls(snapshotScope) : undefined,
                    maxChars: opts.maxChars,
                    delta: opts.delta,
                    recurseIframes: false,
                  });
                  remaining();
                  const backendRefs = Object.entries(captured.refs).map(([ref, info]) => {
                    if (!info.backendDOMNodeId) {
                      throw new Error("Snapshot control has no DOM identity; retry.");
                    }
                    return { ref, backendDOMNodeId: info.backendDOMNodeId };
                  });
                  const marked = await markBackendDomRefsOnPage({
                    page,
                    frame,
                    send,
                    rootBackendNodeId,
                    refs: backendRefs,
                    assertCurrent,
                  });
                  if (marked.size !== backendRefs.length) {
                    throw new Error("Snapshot controls changed before refs were bound; retry.");
                  }
                  remaining();
                  const refs = Object.fromEntries(
                    Object.entries(captured.refs).map(([ref, info]) => {
                      const { backendDOMNodeId: _backend, ...metadata } = info;
                      return [ref, { ...metadata, domMarker: true }];
                    }),
                  );
                  return { ...captured, refs };
                },
              });
            } finally {
              // A timed-out session still owns marker cleanup until its work settles.
              void root.dispose().catch(() => {});
            }
          },
        });
      } finally {
        if (!captureOwnsRoot) {
          void root.dispose().catch(() => {});
        }
      }
      remaining();
      storeRoleRefsForTarget({
        page,
        frame,
        frameSelector: frameSelector || undefined,
        cdpUrl: opts.cdpUrl,
        targetId: opts.targetId,
        refs: result.refs,
        mode: "role",
      });
      return result;
    },
  });
}
