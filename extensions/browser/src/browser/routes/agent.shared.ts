import { asNonArrayRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveCdpControlPolicy } from "../cdp-reachability-policy.js";
import { redactCdpErrorText } from "../cdp.helpers.js";
import { getCurrentHistoryUrlViaCdp } from "../cdp.js";
import { toBrowserErrorResponse } from "../errors.js";
import { assertBrowserNavigationResultAllowed } from "../navigation-guard.js";
import { resolveBrowserNavigationPolicy } from "../navigation-policy.js";
import { browserControlPages, type PrivateBrowserPage } from "../operator-control.js";
import { getBrowserProfileCapabilities } from "../profile-capabilities.js";
import type { PwAiModule } from "../pw-ai-module.js";
import { getPwAiModule } from "../pw-ai-module.js";
import type { InteractionTargetOptions } from "../pw-tools-core.interactions.navigation.js";
import { getBrowserRequestScope, withBrowserRequestScope } from "../request-scope.js";
import type { BrowserRouteContext, ProfileContext } from "../server-context.js";
import { isProfileRestartRequiredError } from "../server-context.lifecycle.js";
import type { BrowserRequest, BrowserResponse } from "./types.js";
import {
  getProfileContext,
  jsonBrowserError,
  jsonError,
  operatorPagesOption,
  runProfileRouteOperation,
} from "./utils.js";

export const SELECTOR_UNSUPPORTED_MESSAGE = [
  "Error: 'selector' is not supported. Use 'ref' from snapshot instead.",
  "",
  "Example workflow:",
  "1. snapshot action to get page state with refs",
  '2. act with ref: "e123" to interact with element',
  "",
  "This is more reliable for modern SPAs.",
].join("\n");

export function readBody(req: BrowserRequest): Record<string, unknown> {
  return asNonArrayRecord(req.body);
}

export function handleRouteError(
  res: BrowserResponse,
  err: unknown,
  options?: { formatMessage?: (err: unknown) => string; mapBrowserError?: boolean },
) {
  if (isProfileRestartRequiredError(err)) {
    throw err;
  }
  const browserMapped =
    options?.mapBrowserError === false ? undefined : toBrowserErrorResponse(err);
  if (browserMapped) {
    return jsonBrowserError(res, browserMapped);
  }
  jsonError(
    res,
    500,
    options?.formatMessage ? options.formatMessage(err) : redactCdpErrorText(String(err)),
  );
}

export function resolveProfileContext(
  req: BrowserRequest,
  res: BrowserResponse,
  ctx: BrowserRouteContext,
): ProfileContext | null {
  const profileCtx = getProfileContext(req, ctx);
  if ("error" in profileCtx) {
    jsonError(res, profileCtx.status, profileCtx.error);
    return null;
  }
  return profileCtx;
}

export function browserNavigationPolicyForProfile(
  ctx: BrowserRouteContext,
  profileCtx: ProfileContext,
) {
  return resolveBrowserNavigationPolicy(ctx.state(), profileCtx.profile);
}

/** Require Playwright support for a route feature, returning a 501 when absent. */
export async function requirePwAi(
  res: BrowserResponse,
  feature: string,
): Promise<PwAiModule | null> {
  const mod = await getPwAiModule({ mode: "soft" });
  if (mod) {
    return mod;
  }
  jsonError(
    res,
    501,
    [
      `Playwright is not available in this gateway build; '${feature}' is unsupported.`,
      "Reinstall or update OpenClaw so the core browser runtime dependency is present, then restart the gateway. In Docker, also install Chromium with the bundled playwright-core CLI.",
      "Docs: /tools/browser-control#playwright-requirement",
    ].join("\n"),
  );
  return null;
}

export type RouteTabContext = {
  profileCtx: ProfileContext;
  privatePage?: PrivateBrowserPage;
  tab: Awaited<ReturnType<ProfileContext["ensureTabAvailable"]>>;
  cdpUrl: string;
  /** The profile's CDP policy; every Playwright read in the route connects under it. */
  cdpPolicy: InteractionTargetOptions["cdpPolicy"];
  signal: AbortSignal;
  assertCurrent?: InteractionTargetOptions["assertCurrent"];
  assertCurrentUrlAllowed?: (url: string, signal?: AbortSignal) => Promise<void>;
  resolveTabUrl: (fallbackUrl?: string) => Promise<string | undefined>;
};

/** The target listing may describe a pending navigation rather than its document. */
export async function assertRouteCurrentDocumentAllowed(
  params: Pick<
    RouteTabContext,
    "profileCtx" | "tab" | "cdpPolicy" | "signal" | "assertCurrentUrlAllowed"
  > & {
    timeoutMs: number;
  },
): Promise<void> {
  const check = params.assertCurrentUrlAllowed;
  if (!check || getBrowserProfileCapabilities(params.profileCtx.profile).usesChromeMcp) {
    return;
  }
  let url: string;
  if (params.tab.wsUrl) {
    url = await getCurrentHistoryUrlViaCdp({
      wsUrl: params.tab.wsUrl,
      lookup: params.tab.wsLookup,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    });
  } else {
    const pw = await getPwAiModule({ mode: "strict" });
    if (!pw) {
      throw new Error("Could not identify the current browser document; retry.");
    }
    url = await pw.getCurrentHistoryUrlViaPlaywright({
      cdpUrl: params.profileCtx.profile.cdpUrl,
      cdpPolicy: params.cdpPolicy,
      targetId: params.tab.targetId,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    });
  }
  if (url !== params.tab.url) {
    await check(url, params.signal);
  }
}

type RouteTabPwContext = RouteTabContext & {
  pw: PwAiModule;
};

type RouteWithTabParams<T> = {
  req: BrowserRequest;
  res: BrowserResponse;
  ctx: BrowserRouteContext;
  profileCtx?: ProfileContext;
  targetId?: string;
  preserveWarmup?: boolean;
  snapshotSelection?: { allowPlaywrightFallback: boolean; timeoutMs?: number };
  /**
   * Set for routes that read from or return data scoped to the selected tab.
   * Leave false only for routes that navigate, activate, close, or otherwise manage the tab.
   */
  enforceCurrentUrlAllowed?: boolean;
  run: (ctx: RouteTabContext) => Promise<T>;
};

export async function withRouteTabContext<T>(
  params: RouteWithTabParams<T>,
): Promise<T | undefined> {
  const profileCtx = params.profileCtx ?? resolveProfileContext(params.req, params.res, params.ctx);
  if (!profileCtx) {
    return undefined;
  }
  try {
    return await runResolvedRouteTab({ ...params, profileCtx });
  } catch (err) {
    handleRouteError(params.res, err);
    return undefined;
  }
}

export async function runResolvedRouteTab<T>(
  params: RouteWithTabParams<T> & { profileCtx: ProfileContext },
): Promise<T | undefined> {
  const { profileCtx } = params;
  const requestAssertCurrent = params.req.assertCurrent;
  const assertCurrent = requestAssertCurrent
    ? () => requestAssertCurrent(profileCtx.profile)
    : undefined;
  try {
    return await runProfileRouteOperation({
      profileCtx,
      signal: params.req.signal,
      assertCurrent: params.req.assertCurrent,
      run: async (signal) => {
        // Agent routes can address local-managed tabs through Playwright when per-tab WS discovery lags.
        const operatorPages = params.snapshotSelection ? {} : operatorPagesOption(params.req);
        const pages = browserControlPages(params.ctx.state(), profileCtx.profile);
        const requested = params.targetId;
        const entering =
          requested && pages?.privateSignIn?.privateTargetId === requested
            ? pages.privateSignIn
            : undefined;
        if (
          requested?.startsWith("private-sign-in-") &&
          (!entering?.view ||
            !operatorPages.includeOperatorPages ||
            params.req.requester?.connId !== pages?.controller?.connId)
        ) {
          jsonError(params.res, 409, "Private sign-in has ended.");
          return undefined;
        }
        const source = await profileCtx.ensureTabAvailable(entering?.sourceTargetId ?? requested, {
          allowPlaywrightFallback: params.snapshotSelection?.allowPlaywrightFallback ?? true,
          signal,
          timeoutMs: params.snapshotSelection
            ? params.snapshotSelection.timeoutMs
            : params.ctx.state().resolved.actionTimeoutMs,
          ...(params.preserveWarmup ? { preserveWarmup: true } : {}),
          ...operatorPages,
        });
        const route = params.req.registeredPath;
        const privatePage =
          entering?.view ??
          (route === "/control" || route === "/trace/stop"
            ? undefined
            : pages?.signedPages?.get(source.targetId));
        const kind = readBody(params.req).kind;
        if (privatePage) {
          const panel = operatorPages.includeOperatorPages === true;
          const allowed = entering
            ? route === "/screencast" ||
              route === "/operator/input" ||
              (route === "/act" && kind === "resize")
            : route === "/snapshot" ||
              route === "/text" ||
              route === "/screenshot" ||
              route === "/screencast" ||
              route === "/navigate" ||
              (panel && route === "/operator/input") ||
              (route === "/act" &&
                (panel ||
                  [
                    "click",
                    "clickCoords",
                    "type",
                    "fill",
                    "press",
                    "hover",
                    "scrollIntoView",
                    "select",
                    "resize",
                  ].includes(String(kind))));
          if (!allowed) {
            jsonError(params.res, 403, "This action is unavailable on a private sign-in page.");
            return undefined;
          }
        }
        const tab = privatePage
          ? {
              targetId: entering?.privateTargetId ?? source.targetId,
              ...(!entering && {
                tabId: source.tabId,
                suggestedTargetId: source.suggestedTargetId,
                label: source.label,
              }),
              title: "",
              type: "page",
              url: privatePage.page.url(),
            }
          : source;
        const navigationPolicy = browserNavigationPolicyForProfile(params.ctx, profileCtx);
        const cdpPolicy = resolveCdpControlPolicy(
          profileCtx.profile,
          params.ctx.state().resolved.ssrfPolicy,
        );
        const assertCurrentUrlAllowed = params.enforceCurrentUrlAllowed
          ? (url: string, operationSignal = signal) =>
              assertBrowserNavigationResultAllowed({
                url,
                signal: operationSignal,
                ...navigationPolicy,
              })
          : undefined;
        const run = async () => {
          await assertCurrentUrlAllowed?.(tab.url);
          await assertRouteCurrentDocumentAllowed({
            profileCtx,
            tab,
            cdpPolicy,
            signal,
            assertCurrentUrlAllowed,
            timeoutMs:
              params.snapshotSelection?.timeoutMs ?? params.ctx.state().resolved.actionTimeoutMs,
          });
          if (assertCurrent) {
            await assertCurrent();
          }
          return await params.run({
            profileCtx,
            privatePage,
            tab,
            cdpUrl: profileCtx.profile.cdpUrl,
            cdpPolicy,
            signal,
            ...(assertCurrent ? { assertCurrent } : {}),
            ...(assertCurrentUrlAllowed ? { assertCurrentUrlAllowed } : {}),
            resolveTabUrl: privatePage
              ? async () => {
                  const url = privatePage.page.url();
                  await assertBrowserNavigationResultAllowed({ url, signal, ...navigationPolicy });
                  return url;
                }
              : (fallbackUrl?: string) =>
                  resolveSafeRouteTabUrl({
                    ctx: params.ctx,
                    profileCtx,
                    targetId: tab.targetId,
                    fallbackUrl,
                    signal,
                    timeoutMs:
                      params.snapshotSelection?.timeoutMs ??
                      params.ctx.state().resolved.actionTimeoutMs,
                    ...operatorPages,
                  }),
          });
        };
        return privatePage
          ? await withBrowserRequestScope(
              {
                ...getBrowserRequestScope(),
                privatePage: {
                  cdpUrl: profileCtx.profile.cdpUrl,
                  targetId: tab.targetId,
                  view: privatePage,
                },
              },
              run,
            )
          : await run();
      },
    });
  } catch (error) {
    if (!params.targetId?.startsWith("private-sign-in-")) {
      throw error;
    }
    jsonError(params.res, 409, "Couldn’t use the private window. Try again or cancel sign-in.");
    return undefined;
  }
}

/**
 * Response-only URL redaction. This swallows policy failures and must not be used as
 * an execution gate; use enforceCurrentUrlAllowed on the route helper instead.
 */
export async function resolveSafeRouteTabUrl(params: {
  ctx: BrowserRouteContext;
  profileCtx: ProfileContext;
  targetId: string;
  fallbackUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  includeOperatorPages?: boolean;
}): Promise<string | undefined> {
  let tabs: Array<{ targetId: string; url: string }>;
  try {
    tabs = await params.profileCtx.listTabs({
      signal: params.signal,
      timeoutMs: params.timeoutMs,
      includeOperatorPages: params.includeOperatorPages,
    });
  } catch {
    params.signal?.throwIfAborted();
    tabs = [];
  }
  const candidateUrl =
    tabs.find((tab) => tab.targetId === params.targetId)?.url ?? params.fallbackUrl;
  if (!candidateUrl) {
    return undefined;
  }
  try {
    await assertBrowserNavigationResultAllowed({
      url: candidateUrl,
      signal: params.signal,
      ...browserNavigationPolicyForProfile(params.ctx, params.profileCtx),
    });
    return candidateUrl;
  } catch {
    params.signal?.throwIfAborted();
    return undefined;
  }
}

type RouteWithPwParams<T> = Omit<RouteWithTabParams<T>, "run"> & {
  feature: string;
  run: (ctx: RouteTabPwContext) => Promise<T>;
};

export async function withPlaywrightRouteContext<T>(
  params: RouteWithPwParams<T>,
): Promise<T | undefined> {
  const { run, feature, ...tabParams } = params;
  return await withRouteTabContext({
    ...tabParams,
    run: async (routeCtx) => {
      const pw = await requirePwAi(params.res, feature);
      if (!pw) {
        return undefined;
      }
      return await run({ ...routeCtx, pw });
    },
  });
}
