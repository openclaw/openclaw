import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import type { Frame } from "playwright-core";
import { snapshotRoleViaCdpSession } from "./cdp-role-snapshot.js";
import {
  buildRoleSnapshotFromAiSnapshot,
  finalizeRoleSnapshot,
  findAiSnapshotFrameRefs,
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
  describeSnapshotField,
  SNAPSHOT_FIELD_POLICY,
  SensitiveSnapshotValues,
} from "./sensitive-field-values.js";
import { appendSnapshotUrls } from "./snapshot-urls.js";

export async function snapshotRoleViaPlaywright(opts: {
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
  ssrfPolicy?: SsrFPolicy;
  delta?: { mode: RoleSnapshotIdentityMode; previousKeys?: ReadonlySet<string> };
}): Promise<RoleSnapshotResult> {
  const page = await prepareSnapshotPageViaPlaywright({
    cdpUrl: opts.cdpUrl,
    cdpPolicy: opts.cdpPolicy,
    targetId: opts.targetId,
    ssrfPolicy: opts.ssrfPolicy,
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
        const raw = await page.ariaSnapshot({ mode: "ai", timeout: ariaSnapshotTimeout });
        assertCurrent();
        // AI mode can omit refs for accessible zero-size fields or merge
        // their value into a name. A name alone cannot identify a secret.
        const marker = SNAPSHOT_FIELD_POLICY.passwordMarker;
        const scopes = [
          page,
          ...findAiSnapshotFrameRefs(raw).map((ref) => page.frameLocator(`aria-ref=${ref}`)),
        ];
        await Promise.all(
          scopes.map(async (frame) => {
            const values = await frame
              .locator(
                `input[type="password" i], input[${marker}], input[autocomplete], textarea[autocomplete]`,
              )
              .evaluateAll((inputs, policy) => {
                const found: (string | null)[] = [];
                const autocomplete = new RegExp(policy.autocompletePattern, "i");
                for (const input of inputs) {
                  try {
                    if (
                      !Element.prototype.checkVisibility.call(input, { visibilityProperty: true })
                    ) {
                      continue;
                    }
                    const marked = Element.prototype.hasAttribute.call(
                      input,
                      policy.passwordMarker,
                    );
                    const type = Element.prototype.getAttribute.call(input, "type");
                    if (!marked && type?.toLowerCase() === "password") {
                      Element.prototype.setAttribute.call(input, policy.passwordMarker, "");
                    } else if (
                      !marked &&
                      !autocomplete.test(
                        Element.prototype.getAttribute.call(input, "autocomplete") ?? "",
                      )
                    ) {
                      continue;
                    }
                    const prototype =
                      input instanceof HTMLTextAreaElement
                        ? HTMLTextAreaElement.prototype
                        : HTMLInputElement.prototype;
                    const value = Reflect.get(prototype, "value", input);
                    found.push(typeof value === "string" ? value : null);
                  } catch {
                    // An unreadable field must not prevent inspection of its siblings.
                    found.push(null);
                  }
                }
                return found;
              }, SNAPSHOT_FIELD_POLICY);
            for (const value of values) {
              sensitive.addObservedValue(value);
            }
          }),
        );
        const snapshot = await redactAiSnapshotFieldValues(
          raw,
          async (ref) => {
            return await page
              .locator(`aria-ref=${ref}`)
              .evaluate(describeSnapshotField, SNAPSHOT_FIELD_POLICY, {
                timeout: Math.max(1, Math.ceil(captureDeadline - performance.now())),
              })
              .catch(() => null);
          },
          sensitive,
        );
        const built = buildRoleSnapshotFromAiSnapshot(snapshot, opts.options);
        if (opts.options === undefined) {
          built.snapshot = snapshot;
        }
        if (opts.urls) {
          built.snapshot = appendSnapshotUrls(
            built.snapshot,
            await collectSnapshotUrls(page),
            sensitive,
          );
        }
        return finalizeRoleSnapshotViaPlaywright({ assertCurrent, built, mode: "aria" });
      },
    });
  }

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
