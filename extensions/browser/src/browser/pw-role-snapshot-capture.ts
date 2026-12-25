import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { Frame } from "playwright-core";
import { snapshotRoleViaCdpSession } from "./cdp-role-snapshot.js";
import {
  assertBrowserFramesAllowed,
  type BrowserNavigationPolicyOptions,
  withBrowserNavigationPolicy,
} from "./navigation-guard.js";
import {
  buildRoleSnapshotFromAiSnapshot,
  finalizeRoleSnapshot,
  findAiSnapshotFrameRefs,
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
import {
  describeSnapshotFields,
  isSensitiveFieldDescriptor,
  SNAPSHOT_FIELD_POLICY,
  SensitiveSnapshotValues,
} from "./sensitive-field-values.js";
import type { AssignSnapshotRef } from "./snapshot-refs.js";
import { appendSnapshotUrls } from "./snapshot-urls.js";

export async function snapshotRoleViaPlaywright(
  opts: {
    cdpUrl: string;
    targetId?: string;
    selector?: string;
    frameSelector?: string;
    refsMode?: "role" | "aria";
    options?: RoleSnapshotOptions;
    urls?: boolean;
    maxChars?: number;
    limit?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    cdpPolicy: SsrFPolicy;
    delta?: { mode: RoleSnapshotIdentityMode; previousKeys?: ReadonlySet<string> };
    assignRef?: AssignSnapshotRef;
  } & BrowserNavigationPolicyOptions,
): Promise<RoleSnapshotResult> {
  const policy = withBrowserNavigationPolicy(opts.ssrfPolicy, opts);
  const page = await prepareSnapshotPageViaPlaywright({
    cdpUrl: opts.cdpUrl,
    cdpPolicy: opts.cdpPolicy,
    targetId: opts.targetId,
    ...policy,
    signal: opts.signal,
    spansFrames: opts.refsMode === "aria",
  });

  function finalizeRoleSnapshotViaPlaywright(params: {
    frameSelector?: string;
    frame?: Frame;
    assertCurrent: () => void;
    mode: "aria" | "role";
    built: { snapshot: string; refs: RoleRefMap };
  }): RoleSnapshotResult {
    const { cdpUrl, targetId, maxChars, limit, delta } = opts;
    params.assertCurrent();
    const finalized = finalizeRoleSnapshot({
      snapshot: params.built.snapshot,
      refs: params.built.refs,
      maxChars,
      limit,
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
        const sensitive = new SensitiveSnapshotValues();
        const maskedLinkRefs = new Set<string>();
        const raw = await page.ariaSnapshot({ mode: "ai", timeout: ariaSnapshotTimeout });
        assertCurrent();
        const marker = SNAPSHOT_FIELD_POLICY.passwordMarker;
        const scopes = [
          page,
          ...findAiSnapshotFrameRefs(raw).map((ref) => page.frameLocator(`aria-ref=${ref}`)),
        ];
        const redacted = await raceWithTimeout(
          async () => {
            await Promise.all(
              scopes.map(async (frame) => {
                const fields = await frame
                  .locator(
                    `input[type="password" i], input[${marker}], input[autocomplete], textarea[autocomplete]`,
                  )
                  .evaluateAll(describeSnapshotFields, {
                    ...SNAPSHOT_FIELD_POLICY,
                    visibleOnly: true,
                  });
                for (const field of fields) {
                  if (field === null || (field && isSensitiveFieldDescriptor(field))) {
                    sensitive.addObservedValue(field?.value ?? null);
                  }
                }
              }),
            );
            assertCurrent();
            return await redactAiSnapshotFieldValues(
              raw,
              async (ref) => {
                const fields = await page
                  .locator(`aria-ref=${ref}`)
                  .evaluate(
                    describeSnapshotFields,
                    { ...SNAPSHOT_FIELD_POLICY, metadataOnly: true },
                    {
                      timeout: Math.max(1, Math.ceil(captureDeadline - performance.now())),
                    },
                  )
                  .catch(() => null);
                return fields?.[0] ?? null;
              },
              sensitive,
              maskedLinkRefs,
            );
          },
          Math.max(1, Math.ceil(captureDeadline - performance.now())),
          () => {
            throw new Error("Browser snapshot capture timed out.");
          },
          { signal: opts.signal },
        );
        assertCurrent();
        const snapshot = prefixMainFrameAiRefs(redacted);
        const built = buildRoleSnapshotFromAiSnapshot(snapshot, opts.options);
        if (opts.options === undefined) {
          built.snapshot = snapshot;
        }
        if (opts.urls) {
          built.snapshot = appendSnapshotUrls(
            built.snapshot,
            await collectSnapshotUrls(page, maskedLinkRefs, captureDeadline),
            sensitive,
          );
        }
        return finalizeRoleSnapshotViaPlaywright({ assertCurrent, built, mode: "aria" });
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
      if (frame && (policy.ssrfPolicy || policy.browserProxyMode)) {
        await assertBrowserFramesAllowed({
          urls: [frame.url()],
          ...policy,
          signal: opts.signal,
        });
        assertCurrent();
      }
      const snapshotScope = frame ?? page;
      const locator = snapshotScope.locator(selector || ":root");
      const selectorMatched =
        !selector ||
        (await withTimeout(locator.count(), ariaSnapshotTimeout, "Role snapshot selector")) > 0;
      if (!selectorMatched) {
        return finalizeRoleSnapshotViaPlaywright({
          frameSelector: frameSelector || undefined,
          frame,
          assertCurrent,
          built: {
            snapshot: opts.options?.interactive ? "(no interactive elements)" : "(empty)",
            refs: {},
          },
          mode: "role",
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
        if (
          selector &&
          (policy.ssrfPolicy || policy.browserProxyMode) &&
          (await root.ownerFrame()) !== (frame ?? page.mainFrame())
        ) {
          throw new Error(
            "Snapshot selector crossed a frame boundary. Select the frame explicitly.",
          );
        }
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
                    assignRef: assignRef && frame ? (prefix) => assignRef(prefix) : assignRef,
                    rootBackendNodeId,
                    options: opts.options,
                    urlEntries: opts.urls ? await collectSnapshotUrls(snapshotScope) : undefined,
                    maxChars: opts.maxChars,
                    limit: opts.limit,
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
