import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { isLocalManagedProfile } from "../config.js";
import { BrowserProfileUnavailableError } from "../errors.js";
import { assertBrowserNavigationResultAllowed } from "../navigation-guard.js";
import {
  beginBrowserPrivateSignIn,
  browserControlPages,
  browserObservationSignal,
  finishBrowserPrivateSignIn,
  PrivateSignInHandbackError,
  readBrowserOperatorControl,
  requestBrowserLogin,
  releaseBrowserOperatorControl,
  takeBrowserOperatorControl,
} from "../operator-control.js";
import { DEFAULT_TRACE_DIR } from "../paths.js";
import { getBrowserProfileCapabilities } from "../profile-capabilities.js";
import { getPwAiModule } from "../pw-ai-module.js";
import { getBrowserRequestScope, noteBrowserPageAccess } from "../request-scope.js";
import { notifyBrowserLoginRequested } from "../screencast/session.js";
import { mintBrowserScreencastToken } from "../screencast/tokens.js";
import type { BrowserRouteContext, ProfileContext } from "../server-context.js";
import { getProfileLifecycle, isProfileOperationCurrent } from "../server-context.lifecycle.js";
import { registerBrowserAgentActRoutes } from "./agent.act.js";
import { registerBrowserOperatorInputRoutes } from "./agent.operator-input.js";
import { createPlaywrightRouteRegistrar } from "./agent.playwright.js";
import {
  browserNavigationPolicyForProfile,
  readBody,
  withRouteTabContext,
} from "./agent.shared.js";
import { registerBrowserAgentSnapshotRoutes } from "./agent.snapshot.js";
import { registerBrowserAgentStorageRoutes } from "./agent.storage.js";
import { registerBrowserBasicRoutes } from "./basic.js";
import { EXISTING_SESSION_LIMITS } from "./existing-session-limits.js";
import { resolveWritableOutputPathOrRespond } from "./output-paths.js";
import { registerBrowserPermissionRoutes } from "./permissions.js";
import { withBrowserProfileCapabilities } from "./profile-capabilities.js";
import { readRoutePositiveInteger } from "./route-numeric.js";
import { registerBrowserTabRoutes } from "./tabs.js";
import type { BrowserRouteRegistrar } from "./types.js";
import { getProfileContext, jsonError, toBoolean } from "./utils.js";

function clampScreencastOption(value: unknown, min: number, max: number, fallback: number) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.floor(value)))
    : fallback;
}

export function registerBrowserRoutes(registrar: BrowserRouteRegistrar, ctx: BrowserRouteContext) {
  const app = withBrowserProfileCapabilities(registrar, ctx);
  registerBrowserBasicRoutes(app, ctx);
  registerBrowserTabRoutes(app, ctx);
  registerBrowserPermissionRoutes(app, ctx);
  registerBrowserAgentSnapshotRoutes(app, ctx);
  app.post("/screencast", async (req, res) => {
    const requesterGone = () => {
      if (!req.requester || req.requester.isCurrent()) {
        return false;
      }
      res.status(401).json({
        error: "The Gateway connection that requested the screencast has ended.",
        code: "SCREENCAST_REQUESTER_GONE",
      });
      return true;
    };
    if (requesterGone()) {
      return;
    }
    const body = readBody(req);
    await withRouteTabContext({
      req,
      res,
      ctx,
      targetId: normalizeOptionalString(body.targetId),
      preserveWarmup: true,
      enforceCurrentUrlAllowed: true,
      run: async ({ profileCtx, tab, cdpUrl, cdpPolicy, signal, resolveTabUrl, privatePage }) => {
        if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
          res.status(501).json({
            error: "Browser screencast is not available for existing-session profiles.",
            code: "SCREENCAST_UNSUPPORTED",
            reason: "existing-session",
          });
          return;
        }
        if (!(await getPwAiModule({ mode: "soft" }))) {
          res.status(501).json({
            error: "Browser screencast requires Playwright in this gateway build.",
            code: "SCREENCAST_UNSUPPORTED",
            reason: "playwright",
          });
          return;
        }
        const state = ctx.state();
        const profileName = profileCtx.profile.name;
        const runtime = state.profiles.get(profileName);
        if (!runtime) {
          throw new BrowserProfileUnavailableError("Browser profile is no longer available.");
        }
        const lifecycle = getProfileLifecycle(runtime);
        const profileSignal = lifecycle.controller.signal;
        const assertResourceCurrent = req.screencastAuthority?.assertCurrent;
        const assertCurrent = () => {
          assertResourceCurrent?.();
          if (
            state.profiles.get(profileName) !== runtime ||
            !isProfileOperationCurrent({ state, runtime, signal: profileSignal })
          ) {
            throw new BrowserProfileUnavailableError("Browser screencast target was superseded.");
          }
        };
        const url = await resolveTabUrl(tab.url);
        signal.throwIfAborted();
        assertCurrent();
        if (requesterGone()) {
          return;
        }
        const retainedRequester = req.screencastAuthority?.retainRequester();
        // The session checks each navigation from a page listener on the shared connection,
        // which runs in another call's async context. Resolve policy as this minting request.
        const runInMintingRequest = AsyncLocalStorage.snapshot();
        try {
          const { token, expiresAtMs } = mintBrowserScreencastToken({
            profileName,
            privatePage,
            hasPendingLogin: () =>
              browserControlPages(state, profileCtx.profile)?.loginRequest?.targetId ===
              tab.targetId,
            observePasskeys:
              runtime.running?.headless === false && profileCtx.profile.engine === "chromium",
            targetId: tab.targetId,
            cdpUrl,
            cdpPolicy,
            maxWidth: clampScreencastOption(body.maxWidth, 320, 2000, 1280),
            maxHeight: clampScreencastOption(body.maxHeight, 320, 2000, 1280),
            quality: clampScreencastOption(body.quality, 30, 90, 70),
            profileSignal,
            lifecycleSignal: AbortSignal.any([
              lifecycle.controller.signal,
              privatePage?.signal ?? browserObservationSignal(state, profileCtx.profile),
              ...(req.screencastAuthority ? [req.screencastAuthority.signal] : []),
            ]),
            requesterSignal: retainedRequester?.signal ?? req.requester?.signal,
            isRequesterCurrent: retainedRequester?.isCurrent ?? req.requester?.isCurrent,
            releaseRequester: retainedRequester?.release,
            assertCurrent,
            checkNavigationAllowed: (nextUrl) =>
              runInMintingRequest(() =>
                assertBrowserNavigationResultAllowed({
                  url: nextUrl,
                  ...browserNavigationPolicyForProfile(ctx, profileCtx),
                }),
              ),
          });
          res.json({
            token,
            wsPath: `/browser/screencast?token=${token}`,
            expiresAtMs,
            targetId: tab.targetId,
            url,
          });
        } catch (error) {
          retainedRequester?.release();
          throw error;
        }
      },
    });
  });
  registerBrowserControlRoutes(app, ctx);
  registerBrowserAgentActRoutes(app, ctx);
  registerBrowserOperatorInputRoutes(app, ctx);
  const register = createPlaywrightRouteRegistrar(app, ctx, "inspection");

  register("get", "/console", "console messages", (input) => {
    const level = normalizeOptionalString(typeof input.level === "string" ? input.level : "");
    return async (pw, target, signal) => ({
      messages: await pw.getConsoleMessagesViaPlaywright({ ...target, signal, level }),
    });
  });

  register(
    "get",
    "/errors",
    "page errors",
    (input) => {
      const clear = toBoolean(input.clear) ?? false;
      return (pw, target, signal) => pw.getPageErrorsViaPlaywright({ ...target, signal, clear });
    },
    EXISTING_SESSION_LIMITS.errors,
  );

  register(
    "get",
    "/requests",
    "network requests",
    (input) => {
      const filter = normalizeOptionalString(typeof input.filter === "string" ? input.filter : "");
      const clear = toBoolean(input.clear) ?? false;
      return (pw, target, signal) =>
        pw.getNetworkRequestsViaPlaywright({ ...target, signal, filter, clear });
    },
    EXISTING_SESSION_LIMITS.requests,
  );

  register(
    "get",
    "/text",
    "page text",
    (input) => {
      const selector = normalizeOptionalString(input.selector);
      const maxChars = readRoutePositiveInteger(input.maxChars, "maxChars");
      return async (pw, target, signal) => {
        const result = await pw.getPageTextViaPlaywright({ ...target, signal, selector, maxChars });
        noteBrowserPageAccess("read");
        return result;
      };
    },
    EXISTING_SESSION_LIMITS.text,
  );

  register("get", "/dialogs", "dialog state", () => async (pw, target, signal) => ({
    browserState: await pw.getObservedBrowserStateViaPlaywright({ ...target, signal }),
  }));

  register("post", "/trace/start", "trace start", (input) => {
    const screenshots = toBoolean(input.screenshots);
    const snapshots = toBoolean(input.snapshots);
    const sources = toBoolean(input.sources);
    return async (pw, { cdpUrl, cdpPolicy, targetId }) => {
      await pw.traceStartViaPlaywright({
        cdpUrl,
        cdpPolicy,
        targetId,
        screenshots,
        snapshots,
        sources,
      });
      return {};
    };
  });

  register("post", "/trace/stop", "trace stop", (input, _params, res) => {
    const requestedPath = readNonBlankString(input.path) ?? "";
    return async (pw, { cdpUrl, cdpPolicy, targetId }) => {
      const tracePath = await resolveWritableOutputPathOrRespond({
        res,
        rootDir: DEFAULT_TRACE_DIR,
        requestedPath,
        scopeLabel: "trace directory",
        defaultFileName: `browser-trace-${crypto.randomUUID()}.zip`,
        ensureRootDir: true,
      });
      if (!tracePath) {
        return null;
      }
      return {
        path: await pw.traceStopViaPlaywright({ cdpUrl, cdpPolicy, targetId, path: tracePath }),
      };
    };
  });
  registerBrowserAgentStorageRoutes(app, ctx);
}

/** Operator take-over: the Control UI connection that takes control is the only input source. */
function registerBrowserControlRoutes(app: BrowserRouteRegistrar, ctx: BrowserRouteContext) {
  const withProfile =
    (
      run: (
        profile: ProfileContext["profile"],
        req: Parameters<Parameters<BrowserRouteRegistrar["get"]>[1]>[0],
      ) => ReturnType<typeof readBrowserOperatorControl>,
    ): Parameters<BrowserRouteRegistrar["get"]>[1] =>
    (req, res) => {
      const profileCtx = getProfileContext(req, ctx);
      if ("error" in profileCtx) {
        return jsonError(res, profileCtx.status, profileCtx.error);
      }
      res.json(run(profileCtx.profile, req));
    };
  app.get(
    "/control",
    withProfile((profile, req) =>
      readBrowserOperatorControl(ctx.state(), profile, req.requester?.connId, req.panelSessionKey),
    ),
  );
  app.post("/control", async (req, res) => {
    const requester = req.requester;
    const body = readBody(req);
    if (
      body.action === "requestLogin" ||
      body.action === "claimLogin" ||
      body.action === "finishLogin"
    ) {
      const profileCtx = getProfileContext(req, ctx);
      if ("error" in profileCtx) {
        return jsonError(res, profileCtx.status, profileCtx.error);
      }
      const profile = profileCtx.profile;
      const state = ctx.state();
      if (body.action === "finishLogin") {
        try {
          if (
            browserControlPages(state, profile)?.privateSignIn?.privateTargetId !== body.targetId
          ) {
            throw new PrivateSignInHandbackError("ended");
          }
          res.json(await finishBrowserPrivateSignIn(state, profile, requester));
        } catch (error) {
          res.status(409).json({
            code: "PRIVATE_SIGN_IN_HANDBACK_FAILED",
            error:
              error instanceof PrivateSignInHandbackError
                ? error.message
                : "Couldn’t hand the page back. Try again or cancel sign-in.",
          });
        }
        return;
      }
      const targetId = normalizeOptionalString(body.targetId);
      if (!targetId) {
        return jsonError(res, 400, "Select the working tab first.");
      }
      if (body.action === "claimLogin") {
        if (!requester?.operatorUi || !requester.connId || !req.panelSessionKey) {
          return jsonError(res, 403, "Open this conversation’s Browser panel.");
        }
        await req.assertCurrent?.(profile);
        try {
          res.json(
            await beginBrowserPrivateSignIn(
              state,
              profile,
              { ...requester, connId: requester.connId },
              targetId,
              req.panelSessionKey,
            ),
          );
        } catch {
          jsonError(
            res,
            409,
            "Couldn’t open the private window. Return to the conversation and try again.",
          );
        }
        return;
      }
      const login = getBrowserRequestScope()?.login;
      if (!login) {
        return jsonError(res, 403, "Private sign-in needs its original conversation.");
      }
      const runtime = state.profiles.get(profile.name);
      if (
        !isLocalManagedProfile(profile) ||
        (profile.engine ?? "chromium") !== "chromium" ||
        !runtime?.running ||
        browserNavigationPolicyForProfile(ctx, profileCtx).browserProxyMode ===
          "explicit-browser-proxy" ||
        process.env.PWDEBUG ||
        process.env.DEBUG?.match(/pw|\*/i)
      ) {
        return jsonError(res, 400, "Private sign-in is unavailable for this browser.");
      }
      const running = runtime.running;
      return await withRouteTabContext({
        req,
        res,
        ctx,
        profileCtx,
        targetId,
        enforceCurrentUrlAllowed: true,
        run: async ({ tab, cdpUrl, cdpPolicy, resolveTabUrl }) => {
          const pw = await getPwAiModule({ mode: "strict" });
          if (!pw) {
            return jsonError(res, 503, "Couldn’t open the private window.");
          }
          const source = await pw.getPageForTargetId({ cdpUrl, cdpPolicy, targetId: tab.targetId });
          const profileSignal = getProfileLifecycle(runtime).controller.signal;
          const url = URL.parse(
            browserControlPages(state, profile)?.signedPages?.get(tab.targetId)?.page.url() ??
              (await resolveTabUrl(tab.url)) ??
              "",
          );
          if (
            !url ||
            url.username ||
            url.password ||
            (url.protocol !== "https:" &&
              !(
                url.protocol === "http:" &&
                ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
              ))
          ) {
            return jsonError(res, 400, "Open the secure sign-in page first.");
          }
          const closed = new AbortController();
          const onClose = () => closed.abort();
          const completion = requestBrowserLogin(
            state,
            profile,
            tab.targetId,
            login.sessionKey,
            () =>
              pw.openPrivateSignIn({
                source,
                url,
                executablePath: running.exe.path,
                noSandbox: state.resolved.noSandbox,
                timeoutMs: state.resolved.actionTimeoutMs,
                cdpUrl,
                policy: browserNavigationPolicyForProfile(ctx, profileCtx),
                signal: profileSignal,
              }),
            AbortSignal.any([
              closed.signal,
              profileSignal,
              ...(login.signal ? [login.signal] : []),
            ]),
          );
          source.once("close", onClose);
          if (source.isClosed()) {
            onClose();
          }
          login.wait(
            completion.finally(() => {
              source.off("close", onClose);
            }),
          );
          notifyBrowserLoginRequested(cdpUrl, tab.targetId);
          res.json({
            status: "login_requested",
            targetId: tab.targetId,
            message: "Please sign in using the Browser panel. The agent is waiting.",
          });
        },
      });
    }
    if (!requester?.connId || !requester.isCurrent()) {
      return jsonError(
        res,
        400,
        "Taking control requires a direct Control UI connection to the browser host.",
      );
    }
    const connId = requester.connId;
    return withProfile((profile) =>
      takeBrowserOperatorControl(ctx.state(), profile, { ...requester, connId }),
    )(req, res);
  });
  app.delete(
    "/control",
    withProfile((profile, req) =>
      releaseBrowserOperatorControl(ctx.state(), profile, req.requester?.connId),
    ),
  );
}
