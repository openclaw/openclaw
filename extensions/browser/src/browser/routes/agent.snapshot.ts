import path from "node:path";
import {
  ensureMediaDir,
  getImageMetadata,
  saveMediaBuffer,
} from "openclaw/plugin-sdk/media-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { createBrowserTabObservation } from "../../browser-runtime-state.js";
import {
  resolveBrowserNavigationTimeoutMs,
  resolvedBrowserNavigationTiming,
  resolveBrowserSnapshotCaptureMs,
} from "../act-policy.js";
import { assertCdpDocumentAllowed, type CdpDocumentIdentities } from "../cdp-page-session.js";
import { resolveCdpControlPolicy } from "../cdp-reachability-policy.js";
import {
  captureScreenshot,
  getDocumentIdentitiesViaCdp,
  snapshotAria,
  snapshotRoleViaCdp,
} from "../cdp.js";
import type { ChromeMcpTargetOperation } from "../chrome-mcp-contracts.js";
import {
  navigateChromeMcpPage,
  takeChromeMcpScreenshot,
  takeChromeMcpSnapshot,
} from "../chrome-mcp.js";
import {
  collectChromeMcpSnapshotUrls,
  takeChromeMcpLabeledScreenshot,
} from "../chrome-mcp.snapshot-page.js";
import { buildChromeMcpRouteSnapshot } from "../chrome-mcp.snapshot-result.js";
import { flattenChromeMcpSnapshotToAriaResult } from "../chrome-mcp.snapshot.js";
import { DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS } from "../constants.js";
import {
  assertChromeMcpNavigationAllowed,
  assertBrowserFramesAllowed,
  assertBrowserNavigationResultAllowed,
} from "../navigation-guard.js";
import { getBrowserProfileCapabilities } from "../profile-capabilities.js";
import { getLoadedPwAiModule, getPwAiModule } from "../pw-ai-module.js";
import { finalizeRoleSnapshot } from "../pw-role-snapshot.js";
import { noteBrowserPageAccess } from "../request-scope.js";
import { scaleAnnotations } from "../screenshot-annotate.js";
import {
  DEFAULT_BROWSER_SCREENSHOT_MAX_BYTES,
  DEFAULT_BROWSER_SCREENSHOT_MAX_SIDE,
  normalizeBrowserScreenshot,
  type ScreenshotCapture,
} from "../screenshot.js";
import { SensitiveSnapshotValues } from "../sensitive-field-values.js";
import { resolveProfileHeadless } from "../server-context.availability.js";
import type { BrowserRouteContext } from "../server-context.js";
import {
  getPreviousSnapshotKeys,
  recordSnapshotKeys,
  type SnapshotDeltaFamily,
} from "../snapshot-delta-cache.js";
import { createSnapshotRefAssigner } from "../snapshot-refs.js";
import { appendSnapshotUrls } from "../snapshot-urls.js";
import { normalizeBrowserTimerDelayMs } from "../timer-delay.js";
import {
  browserNavigationPolicyForProfile,
  assertRouteCurrentDocumentAllowed,
  handleRouteError,
  readBody,
  requirePwAi,
  resolveProfileContext,
  withPlaywrightRouteContext,
  withRouteTabContext,
} from "./agent.shared.js";
import * as snapshotTarget from "./agent.snapshot-target.js";
import { resolveSnapshotPlan } from "./agent.snapshot.plan.js";
import { EXISTING_SESSION_LIMITS } from "./existing-session-limits.js";
import { readRoutePositiveInteger, readRouteTimerTimeoutMs } from "./route-numeric.js";
import type { BrowserRouteRegistrar } from "./types.js";
import { jsonError, runProfileRouteOperation, toBoolean, toStringOrEmpty } from "./utils.js";

async function saveBrowserMedia(buffer: Buffer, contentType: string, maxBytes: number) {
  await ensureMediaDir();
  const saved = await saveMediaBuffer(buffer, contentType, "browser", maxBytes);
  return path.resolve(saved.path);
}

async function saveBrowserScreenshot(capture: ScreenshotCapture, type: "png" | "jpeg") {
  const normalized = await normalizeBrowserScreenshot(capture.buffer, {
    maxSide: DEFAULT_BROWSER_SCREENSHOT_MAX_SIDE,
  });
  let annotations = capture.annotations;
  const originalBuffer = capture.buffer;
  if (annotations?.length) {
    const orig = normalized.sourceDimensions;
    if (originalBuffer !== normalized.buffer && orig?.width && orig?.height) {
      const next = await getImageMetadata(normalized.buffer);
      if (
        next?.width &&
        next?.height &&
        (next.width !== orig.width || next.height !== orig.height)
      ) {
        annotations = scaleAnnotations(
          annotations,
          next.width / orig.width,
          next.height / orig.height,
        );
      }
    }
  }
  const imagePath = await saveBrowserMedia(
    normalized.buffer,
    normalized.contentType ?? `image/${type}`,
    DEFAULT_BROWSER_SCREENSHOT_MAX_BYTES,
  );
  return {
    imagePath,
    ...(capture.closedSelectMenuId && { closedSelectMenuId: capture.closedSelectMenuId }),
    ...(capture.viewport && { viewport: capture.viewport }),
    imageType: normalized.contentType?.includes("jpeg") ? "jpeg" : type,
    ...(typeof capture.labels === "number" ? { labels: true, labelsCount: capture.labels } : {}),
    ...(typeof capture.skipped === "number" ? { labelsSkipped: capture.skipped } : {}),
    ...(capture.truncated ? { truncated: true } : {}),
    ...(annotations?.length ? { annotations } : {}),
  };
}

export function registerBrowserAgentSnapshotRoutes(
  app: BrowserRouteRegistrar,
  ctx: BrowserRouteContext,
) {
  app.post("/navigate", async (req, res) => {
    const body = readBody(req);
    const url = toStringOrEmpty(body.url);
    const targetId = toStringOrEmpty(body.targetId) || undefined;
    if (!url) {
      return jsonError(res, 400, "url is required");
    }
    let timeoutMs: number | undefined;
    try {
      const requestedTimeoutMs = readRouteTimerTimeoutMs(body.timeoutMs);
      timeoutMs =
        requestedTimeoutMs === undefined
          ? undefined
          : resolveBrowserNavigationTimeoutMs(requestedTimeoutMs);
    } catch (err) {
      return jsonError(res, 400, String(err instanceof Error ? err.message : err));
    }
    const timing = resolvedBrowserNavigationTiming(timeoutMs);
    await withRouteTabContext({
      req,
      res,
      ctx,
      targetId,
      run: async ({ profileCtx, tab, cdpUrl, cdpPolicy, signal, assertCurrent }) => {
        await snapshotTarget.assertTabNotCrashed(ctx, profileCtx.profile.name, tab, signal);
        if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
          const ssrfPolicyOpts = browserNavigationPolicyForProfile(ctx, profileCtx);
          await assertChromeMcpNavigationAllowed({ url, ...ssrfPolicyOpts });
          const result = await navigateChromeMcpPage({
            profileName: profileCtx.profile.name,
            profile: profileCtx.profile,
            targetId: tab.targetId,
            url,
            ...timing,
            signal,
          });
          await assertBrowserNavigationResultAllowed({ url: result.url, ...ssrfPolicyOpts });
          return res.json({ ok: true, targetId: tab.targetId, ...result });
        }
        const pw = await requirePwAi(res, "navigate");
        if (!pw) {
          return;
        }
        const resolveRelayTarget = await snapshotTarget.captureBrowserOperationTarget({
          ctx,
          profileName: profileCtx.profile.name,
          targetId: tab.targetId,
        });
        try {
          const result = await pw.navigateViaPlaywright({
            cdpUrl,
            cdpPolicy,
            targetId: tab.targetId,
            url,
            ...timing,
            signal,
            ...(assertCurrent ? { assertCurrent } : {}),
            ...(resolveRelayTarget
              ? {
                  resolveOperationTarget: resolveRelayTarget,
                  relayReference: resolveRelayTarget.reference,
                }
              : {}),
            ...browserNavigationPolicyForProfile(ctx, profileCtx),
          });
          const currentTargetId = await snapshotTarget.resolveOperationTargetOutcome({
            actedOnTargetId: tab.targetId,
            operationTargetId: result.targetId,
            resolveRelayTarget,
          });
          res.json({ ok: true, ...result, targetId: currentTargetId });
        } finally {
          await resolveRelayTarget?.release();
        }
      },
    });
  });

  app.post("/pdf", async (req, res) => {
    const body = readBody(req);
    const targetId = toStringOrEmpty(body.targetId) || undefined;
    const profileCtx = resolveProfileContext(req, res, ctx);
    if (!profileCtx) {
      return;
    }
    if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
      return jsonError(res, 501, EXISTING_SESSION_LIMITS.snapshot.pdfUnsupported);
    }
    await withPlaywrightRouteContext({
      req,
      res,
      ctx,
      profileCtx,
      targetId,
      feature: "pdf",
      enforceCurrentUrlAllowed: true,
      run: async ({ cdpUrl, cdpPolicy, tab, pw, signal, assertCurrentUrlAllowed }) => {
        const pdf = await pw.pdfViaPlaywright({
          cdpUrl,
          cdpPolicy,
          targetId: tab.targetId,
          signal,
          assertCurrentUrlAllowed,
        });
        const pdfPath = await saveBrowserMedia(
          pdf.buffer,
          "application/pdf",
          pdf.buffer.byteLength,
        );
        res.json({
          ok: true,
          path: pdfPath,
          targetId: tab.targetId,
          url: tab.url,
        });
      },
    });
  });

  app.post("/screenshot", async (req, res) => {
    const body = readBody(req);
    const targetId = toStringOrEmpty(body.targetId) || undefined;
    const fullPage = toBoolean(body.fullPage) ?? false;
    const ref = toStringOrEmpty(body.ref) || undefined;
    const element = toStringOrEmpty(body.element) || undefined;
    const labels = toBoolean(body.labels) ?? false;
    const type = body.type === "jpeg" ? "jpeg" : "png";
    let timeoutMs = resolveTimeoutMs(
      "plugin.browser.screenshot",
      DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS,
    );
    try {
      const timeoutMsRaw = readRoutePositiveInteger(body.timeoutMs, "timeoutMs");
      if (timeoutMsRaw !== undefined) {
        timeoutMs = normalizeBrowserTimerDelayMs(timeoutMsRaw);
      }
    } catch (err) {
      return jsonError(res, 400, String(err instanceof Error ? err.message : err));
    }

    if (fullPage && (ref || element)) {
      return jsonError(res, 400, "fullPage is not supported for element screenshots");
    }

    const observer = createBrowserTabObservation();
    await withRouteTabContext({
      req,
      res,
      ctx,
      targetId,
      preserveWarmup: toBoolean(req.query.operatorInput) === false,
      enforceCurrentUrlAllowed: true,
      run: async ({
        profileCtx,
        tab,
        cdpUrl,
        cdpPolicy,
        signal: routeSignal,
        assertCurrentUrlAllowed,
      }) => {
        observer.select(tab.targetId);
        const signal = AbortSignal.any([routeSignal, observer.signal]);
        await snapshotTarget.assertTabNotCrashed(ctx, profileCtx.profile.name, tab, signal);
        const jsonScreenshot = (image: Awaited<ReturnType<typeof saveBrowserScreenshot>>) => {
          const { imagePath, imageType: _imageType, ...details } = image;
          signal.throwIfAborted();
          res.json({ ok: true, path: imagePath, targetId: tab.targetId, url: tab.url, ...details });
        };
        if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
          const operation: ChromeMcpTargetOperation = {
            profileName: profileCtx.profile.name,
            profile: profileCtx.profile,
            targetId: tab.targetId,
            timeoutMs,
            signal,
            assertCurrentUrlAllowed,
          };
          if (element) {
            return jsonError(res, 400, EXISTING_SESSION_LIMITS.snapshot.screenshotElement);
          }
          if (labels) {
            const capture = await takeChromeMcpLabeledScreenshot({
              ...operation,
              ...(ref ? { refs: [ref] } : {}),
              clipToRef: Boolean(ref),
              uid: ref,
              fullPage,
              format: type,
            });
            const image = await saveBrowserScreenshot(capture, type);
            return jsonScreenshot(image);
          }
          const buffer = await takeChromeMcpScreenshot({
            ...operation,
            uid: ref,
            fullPage,
            format: type,
          });
          jsonScreenshot(await saveBrowserScreenshot({ buffer }, type));
          return;
        }

        let capture: ScreenshotCapture;
        const shouldUsePlaywright =
          labels ||
          getLoadedPwAiModule()?.hasCachedPlaywrightBrowserConnection(cdpUrl) ||
          !tab.wsUrl ||
          Boolean(ref) ||
          Boolean(element);
        if (shouldUsePlaywright) {
          const pw = await requirePwAi(res, "screenshot");
          if (!pw) {
            return;
          }
          const snap =
            labels && !ref
              ? await pw.snapshotRoleViaPlaywright({
                  cdpUrl,
                  cdpPolicy,
                  targetId: tab.targetId,
                  assignRef: createSnapshotRefAssigner(
                    await pw
                      .getDocumentIdentitiesViaPlaywright({
                        cdpUrl,
                        cdpPolicy,
                        targetId: tab.targetId,
                        timeoutMs,
                        signal,
                      })
                      .then(({ mainFrame }) => mainFrame)
                      .catch(() => undefined),
                  ),
                  ...browserNavigationPolicyForProfile(ctx, profileCtx),
                  timeoutMs,
                  signal,
                })
              : undefined;
          const screenshotOptions: Parameters<typeof pw.takeScreenshotViaPlaywright>[0] = {
            ...(typeof body.selectMenuId === "string" && { selectMenuId: body.selectMenuId }),
            cdpUrl,
            cdpPolicy,
            targetId: tab.targetId,
            ref,
            element,
            fullPage,
            type,
            timeoutMs,
            signal,
            assertCurrentUrlAllowed,
            headless: await resolveProfileHeadless(ctx.state(), profileCtx.profile),
          };
          capture = labels
            ? await pw.screenshotWithLabelsViaPlaywright({ ...screenshotOptions, refs: snap?.refs })
            : await pw.takeScreenshotViaPlaywright(screenshotOptions);
        } else {
          capture = await captureScreenshot({
            wsUrl: tab.wsUrl ?? "",
            ...(tab.wsLookup ? { lookup: tab.wsLookup } : {}),
            fullPage,
            format: type,
            quality: type === "jpeg" ? 85 : undefined,
            timeoutMs,
            signal,
            assertCurrentUrlAllowed,
            headless: await resolveProfileHeadless(ctx.state(), profileCtx.profile),
          });
        }

        signal.throwIfAborted();
        jsonScreenshot(await saveBrowserScreenshot(capture, type));
      },
    }).finally(() => observer.release());
  });

  app.get("/snapshot", async (req, res) => {
    const profileCtx = resolveProfileContext(req, res, ctx);
    if (!profileCtx) {
      return;
    }
    const targetId = typeof req.query.targetId === "string" ? req.query.targetId.trim() : "";
    const pwModule = await getPwAiModule({ mode: "soft" });
    const hasPlaywright = Boolean(pwModule);
    const plan = resolveSnapshotPlan({
      profile: profileCtx.profile,
      query: req.query,
      hasPlaywright,
    });
    const usesChromeMcp = getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp;
    if ((plan.labels || plan.mode === "efficient") && plan.format === "aria") {
      return jsonError(res, 400, "labels/mode=efficient require format=ai");
    }
    if (usesChromeMcp && (plan.selectorValue || plan.frameSelectorValue)) {
      return jsonError(res, 400, EXISTING_SESSION_LIMITS.snapshot.snapshotSelector);
    }

    const observer = createBrowserTabObservation();
    try {
      await runProfileRouteOperation({
        profileCtx,
        signal: req.signal ? AbortSignal.any([req.signal, observer.signal]) : observer.signal,
        assertCurrent: req.assertCurrent,
        run: async (signal) => {
          const tab = await profileCtx.ensureTabAvailable(targetId || undefined, {
            allowPlaywrightFallback: hasPlaywright,
            signal,
            timeoutMs: plan.timeoutMs,
          });
          observer.select(tab.targetId);
          const ssrfPolicyOpts = browserNavigationPolicyForProfile(ctx, profileCtx);
          const assertCurrentUrlAllowed =
            ssrfPolicyOpts.ssrfPolicy || ssrfPolicyOpts.browserProxyMode
              ? (url: string, operationSignal = signal) =>
                  assertBrowserNavigationResultAllowed({
                    url,
                    signal: operationSignal,
                    ...ssrfPolicyOpts,
                  })
              : undefined;
          await assertCurrentUrlAllowed?.(tab.url);
          await assertRouteCurrentDocumentAllowed({
            profileCtx,
            tab,
            signal,
            assertCurrentUrlAllowed,
            cdpPolicy: resolveCdpControlPolicy(profileCtx.profile, ctx.state().resolved.ssrfPolicy),
            timeoutMs: plan.timeoutMs ?? ctx.state().resolved.actionTimeoutMs,
          });
          await req.assertCurrent?.(profileCtx.profile);
          await snapshotTarget.assertTabNotCrashed(ctx, profileCtx.profile.name, tab, signal);
          const jsonSnapshot = (snapshot: Record<string, unknown>) => {
            observer.signal.throwIfAborted();
            if (!plan.labels && !usesChromeMcp) {
              noteBrowserPageAccess("read");
            }
            res.json({
              ok: true,
              format: plan.format,
              targetId: tab.targetId,
              url: tab.url,
              ...snapshot,
            });
          };
          const snapshotOptions = {
            interactive: plan.interactive,
            compact: plan.compact,
            maxDepth: plan.depth,
          };
          const deltaFamily: SnapshotDeltaFamily | undefined =
            plan.format === "ai"
              ? {
                  identity: usesChromeMcp
                    ? "aria"
                    : plan.wantsRoleSnapshot
                      ? plan.refsMode === "aria"
                        ? "aria"
                        : "role"
                      : pwModule
                        ? "aria"
                        : "role",
                  interactive: plan.interactive,
                  compact: plan.compact,
                  depth: plan.depth,
                  selector: plan.selectorValue,
                  frame: plan.frameSelectorValue,
                  urls: plan.urls,
                  maxChars: plan.resolvedMaxChars,
                }
              : undefined;
          if (usesChromeMcp) {
            const operation: ChromeMcpTargetOperation = {
              profileName: profileCtx.profile.name,
              profile: profileCtx.profile,
              targetId: tab.targetId,
              timeoutMs: plan.timeoutMs,
              signal,
              assertCurrentUrlAllowed,
            };
            const sensitive = new SensitiveSnapshotValues();
            const maskedAnchorRefs = plan.urls ? new Set<string>() : undefined;
            const snapshot = await takeChromeMcpSnapshot(operation, sensitive, maskedAnchorRefs);
            if (plan.format === "aria") {
              return jsonSnapshot(flattenChromeMcpSnapshotToAriaResult(snapshot, plan.limit));
            }
            const built = buildChromeMcpRouteSnapshot({
              root: snapshot,
              options: snapshotOptions,
            });
            const builtWithUrls = plan.urls
              ? {
                  ...built,
                  snapshot: appendSnapshotUrls(
                    built.snapshot,
                    await collectChromeMcpSnapshotUrls(operation, maskedAnchorRefs),
                    sensitive,
                  ),
                }
              : built;
            const finalizedBase = finalizeRoleSnapshot({
              ...builtWithUrls,
              maxChars: plan.resolvedMaxChars,
              limit: plan.limit,
            });
            const finalized =
              built.truncated && !finalizedBase.truncated
                ? { ...finalizedBase, truncated: true }
                : finalizedBase;
            if (plan.labels) {
              const capture = await takeChromeMcpLabeledScreenshot({
                ...operation,
                refs: Object.keys(finalized.refs),
                format: "png",
              });
              const image = await saveBrowserScreenshot(capture, "png");
              return jsonSnapshot({ ...image, ...finalized });
            }
            return jsonSnapshot(finalized);
          }
          const playwrightTarget = {
            cdpUrl: profileCtx.profile.cdpUrl,
            cdpPolicy: resolveCdpControlPolicy(profileCtx.profile, ctx.state().resolved.ssrfPolicy),
            targetId: tab.targetId,
          };
          const readPlaywrightDocumentIdentities = pwModule?.getDocumentIdentitiesViaPlaywright;
          const observedBrowserState = pwModule
            ? await pwModule
                .getObservedBrowserStateViaPlaywright({
                  ...playwrightTarget,
                  ...browserNavigationPolicyForProfile(ctx, profileCtx),
                  signal,
                })
                .catch(() => undefined)
            : undefined;
          const browserStateFields =
            observedBrowserState &&
            (observedBrowserState.dialogs.pending.length ||
              observedBrowserState.dialogs.recent.length)
              ? { browserState: observedBrowserState }
              : {};
          if (observedBrowserState?.dialogs.pending.length) {
            return jsonSnapshot({
              blockedByDialog: true,
              ...browserStateFields,
              ...(plan.format === "aria" ? { nodes: [] } : { snapshot: "", refs: {} }),
            });
          }
          const readDocumentIdentities = async (): Promise<CdpDocumentIdentities> => {
            const playwrightIdentities = readPlaywrightDocumentIdentities
              ? await readPlaywrightDocumentIdentities({
                  ...playwrightTarget,
                  timeoutMs: plan.timeoutMs,
                  signal,
                }).catch(() => undefined)
              : undefined;
            if (playwrightIdentities?.mainFrame || !tab.wsUrl) {
              return playwrightIdentities ?? {};
            }
            return await getDocumentIdentitiesViaCdp({
              wsUrl: tab.wsUrl,
              ...(tab.wsLookup ? { lookup: tab.wsLookup } : {}),
              timeoutMs: plan.timeoutMs,
              signal,
            }).catch(() => ({}));
          };
          const initialIdentities = await readDocumentIdentities();
          await assertCdpDocumentAllowed(initialIdentities, { assertCurrentUrlAllowed, signal });
          const initialDocumentIdentity = initialIdentities.mainFrame;
          const snapshotSpansFrames =
            plan.format === "ai" &&
            !plan.frameSelectorValue &&
            (plan.refsMode === "aria" || !pwModule || !plan.wantsRoleSnapshot);
          const deltaDocumentIdentity =
            snapshotSpansFrames || plan.frameSelectorValue
              ? initialIdentities.frameTree
              : initialDocumentIdentity;
          const deltaKey =
            deltaFamily && deltaDocumentIdentity
              ? {
                  profile: profileCtx.profile.name,
                  targetId: tab.targetId,
                  documentIdentity: deltaDocumentIdentity,
                  family: deltaFamily,
                }
              : undefined;
          const previousKeys = deltaKey ? getPreviousSnapshotKeys(ctx, deltaKey) : undefined;
          const delta =
            deltaFamily && previousKeys !== undefined
              ? { mode: deltaFamily.identity, previousKeys }
              : undefined;
          const assertDocumentIdentityUnchanged = async () => {
            if (!initialDocumentIdentity) {
              return;
            }
            const finalIdentities = await readDocumentIdentities();
            if (
              finalIdentities.mainFrame !== initialDocumentIdentity ||
              (snapshotSpansFrames &&
                initialIdentities.frameTree &&
                finalIdentities.frameTree !== initialIdentities.frameTree)
            ) {
              throw new Error(
                "Frame changed while its browser snapshot was being captured; retry.",
              );
            }
          };
          const publishSnapshot = async (snapshot: () => Record<string, unknown>) => {
            await assertDocumentIdentityUnchanged();
            return jsonSnapshot({ ...browserStateFields, ...snapshot() });
          };
          const playwrightTimeoutMs =
            plan.timeoutMs !== undefined && req.query.timeoutSource === "inferred"
              ? resolveBrowserSnapshotCaptureMs(undefined, plan.timeoutMs)
              : plan.timeoutMs;
          if (plan.format === "ai") {
            const roleSnapshotArgs = {
              ...playwrightTarget,
              ...browserNavigationPolicyForProfile(ctx, profileCtx),
              urls: plan.urls,
              timeoutMs: playwrightTimeoutMs,
              signal,
              delta,
              assignRef: createSnapshotRefAssigner(initialDocumentIdentity),
              limit: plan.limit,
              ...(plan.wantsRoleSnapshot
                ? {
                    selector: plan.selectorValue,
                    frameSelector: plan.frameSelectorValue,
                    refsMode: plan.refsMode,
                    maxChars: plan.resolvedMaxChars,
                    options: snapshotOptions,
                  }
                : {
                    refsMode: "aria" as const,
                    ...(typeof plan.resolvedMaxChars === "number"
                      ? { maxChars: plan.resolvedMaxChars }
                      : {}),
                  }),
            };

            const cdpRoleWsUrl =
              plan.refsMode !== "aria" && !plan.selectorValue && !plan.frameSelectorValue
                ? tab.wsUrl
                : null;
            let usedCdpRoleSnapshot = false;
            let cdpCaptureDeadlineMs: number | undefined;
            const cdpRoleSnapshot = async (recurseIframes = true) => {
              if (!cdpRoleWsUrl) {
                return null;
              }
              cdpCaptureDeadlineMs =
                performance.now() +
                (plan.timeoutMs ?? resolveTimeoutMs("plugin.browser.snapshot", 5_000));
              const snapshot = await snapshotRoleViaCdp({
                wsUrl: cdpRoleWsUrl,
                ...(tab.wsLookup ? { lookup: tab.wsLookup } : {}),
                urls: plan.urls,
                recurseIframes,
                ...(ssrfPolicyOpts.ssrfPolicy
                  ? {
                      assertFramesAllowed: (urls: string[]) =>
                        assertBrowserFramesAllowed({ urls, ...ssrfPolicyOpts }),
                    }
                  : {}),
                timeoutMs: plan.timeoutMs,
                maxChars: plan.resolvedMaxChars,
                limit: plan.limit,
                options: snapshotOptions,
                delta,
                assignRef: createSnapshotRefAssigner(initialDocumentIdentity),
              });
              usedCdpRoleSnapshot = true;
              return snapshot;
            };

            const pw = pwModule;
            const cdpFirstPw = pw && plan.wantsRoleSnapshot && cdpRoleWsUrl ? pw : null;
            const snap = cdpFirstPw
              ? await cdpRoleSnapshot(false).catch(async () => {
                  signal.throwIfAborted();
                  return await cdpFirstPw.snapshotRoleViaPlaywright(roleSnapshotArgs);
                })
              : pw
                ? await pw.snapshotRoleViaPlaywright(roleSnapshotArgs)
                : await cdpRoleSnapshot();
            if (!snap) {
              await requirePwAi(res, "ai snapshot");
              return;
            }
            if (usedCdpRoleSnapshot && pw && "refs" in snap) {
              await assertDocumentIdentityUnchanged();
              await pw.storeSnapshotRefsViaPlaywright({
                ...playwrightTarget,
                refs: snap.refs,
                signal,
                deadlineMs: cdpCaptureDeadlineMs,
                ...(initialDocumentIdentity
                  ? { expectedDocumentIdentity: initialDocumentIdentity }
                  : {}),
              });
            }
            let image: Awaited<ReturnType<typeof saveBrowserScreenshot>> | undefined;
            if (plan.labels) {
              if (!pw) {
                return jsonError(res, 501, "Snapshot labels require Playwright.");
              }
              const labeled = await pw.screenshotWithLabelsViaPlaywright({
                ...playwrightTarget,
                refs: "refs" in snap ? snap.refs : {},
                type: "png",
                timeoutMs: plan.timeoutMs,
                signal,
                headless: await resolveProfileHeadless(ctx.state(), profileCtx.profile),
              });
              image = await saveBrowserScreenshot(labeled, "png");
            }

            return await publishSnapshot(() => {
              if (deltaKey) {
                recordSnapshotKeys(ctx, { ...deltaKey, refs: snap.refs ?? {} });
              }
              return { ...image, ...snap };
            });
          }

          let resolved: Awaited<ReturnType<typeof snapshotAria>>;
          if (!tab.wsUrl) {
            const pw = await requirePwAi(res, "aria snapshot");
            if (!pw) {
              return;
            }
            resolved = await pw.snapshotAriaViaPlaywright({
              ...playwrightTarget,
              limit: plan.limit,
              timeoutMs: playwrightTimeoutMs,
              ...browserNavigationPolicyForProfile(ctx, profileCtx),
              signal,
              assignRef: createSnapshotRefAssigner(initialDocumentIdentity),
            });
          } else {
            const captureDeadlineMs =
              performance.now() +
              (plan.timeoutMs ?? resolveTimeoutMs("plugin.browser.snapshot", 5_000));
            resolved = await snapshotAria({
              wsUrl: tab.wsUrl ?? "",
              ...(tab.wsLookup ? { lookup: tab.wsLookup } : {}),
              limit: plan.limit,
              timeoutMs: plan.timeoutMs,
              assignRef: createSnapshotRefAssigner(initialDocumentIdentity),
            });
            await assertDocumentIdentityUnchanged();
            await pwModule?.storeSnapshotRefsViaPlaywright?.({
              ...playwrightTarget,
              nodes: resolved.nodes,
              signal,
              deadlineMs: captureDeadlineMs,
              ...(initialDocumentIdentity
                ? { expectedDocumentIdentity: initialDocumentIdentity }
                : {}),
            });
          }
          return await publishSnapshot(() => resolved);
        },
      });
    } catch (err) {
      handleRouteError(res, err);
    } finally {
      observer.release();
    }
  });
}
