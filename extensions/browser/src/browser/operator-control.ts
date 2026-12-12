import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { Page } from "playwright-core";
import type { ResolvedBrowserProfile } from "./profile.types.js";
import type { BrowserRequest } from "./routes/types.js";
import type { BrowserServerState } from "./server-context.types.js";

export const BROWSER_OPERATOR_CONTROL_MESSAGE =
  "Browser input paused while the operator has control; wait until they release control in the Browser panel";
export const BROWSER_PRIVATE_SIGN_IN_MESSAGE =
  "The user is signing in privately. Wait until they hand the page back.";
const BROWSER_OPERATOR_CONTROL_IDLE_MS = 5 * 60_000;

const handbackMessages = {
  incomplete: "Finish signing in, then review the page.",
  originalSite: "Return to the site where you started signing in, then review the page.",
  noSession:
    "Finish signing in first. If you’re already signed in, cancel and use another sign-in method.",
  restore: "This site couldn’t keep you signed in. Cancel and use another sign-in method.",
  changed: "The page changed. Go back to sign-in and review it again.",
  owner: "Use the Browser panel where you started signing in.",
  ended: "Private sign-in has ended. Ask the agent to request it again.",
} as const;

export class PrivateSignInHandbackError extends Error {
  constructor(reason: keyof typeof handbackMessages) {
    super(handbackMessages[reason]);
  }
}

export type BrowserLoginOutcome = "handed_back" | "cancelled";

export type PrivateBrowserPage = {
  id: string;
  page: Page;
  signal: AbortSignal;
};
export type PrivateSignInWindow = {
  readonly view: PrivateBrowserPage;
  readonly reviewing: boolean;
  close: () => void;
  review: () => Promise<void>;
  resume: () => Promise<void>;
  confirm: () => Promise<PrivateBrowserPage>;
};

type LoginClaim = { window?: PrivateSignInWindow; pending?: boolean };

type ProfileControl = {
  loginRequest?: {
    targetId: string;
    sessionKey: string;
    open: () => Promise<PrivateSignInWindow>;
    claimTimer: NodeJS.Timeout;
    claim?: LoginClaim;
    settle: (status: BrowserLoginOutcome) => void;
  };
  observations?: AbortController;
  signedPages?: Map<string, PrivateBrowserPage>;
  controller?: { connId: string; lastInputAt: number; release: () => void };
};

const controls = new WeakMap<BrowserServerState, Map<string, ProfileControl>>();

/**
 * Control belongs to the browser, not the profile name: several profiles may reach one browser
 * through the same cdpUrl. Existing-session profiles without a cdpUrl attach to the local Chrome
 * profile in their user data dir. Spelling one address two ways (localhost vs 127.0.0.1) still
 * gives two keys; accepted, as it needs a deliberately split config.
 */
function browserKey(profile: ResolvedBrowserProfile): string {
  return profile.cdpUrl || `${profile.driver}:${profile.userDataDir ?? "default"}`;
}

function profileControl(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
): ProfileControl {
  let byProfile = controls.get(state);
  if (!byProfile) {
    byProfile = new Map();
    controls.set(state, byProfile);
  }
  let control = byProfile.get(browserKey(profile));
  if (!control) {
    control = {};
    byProfile.set(browserKey(profile), control);
  }
  return control;
}

// GET routes and these POST routes only read the page; everything else is input.
const OBSERVATION_POST_ROUTES = new Set([
  "/screenshot",
  "/pdf",
  "/screencast",
  "/response/body",
  "/trace/start",
  "/trace/stop",
]);

export function isBrowserInputRoute(method: "GET" | "POST" | "DELETE", path: string): boolean {
  return method !== "GET" && !OBSERVATION_POST_ROUTES.has(path);
}

/** False while a connection other than `connId` holds control of this browser. */
export function admitBrowserInput(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  connId: string | undefined,
): boolean {
  const controller = controls.get(state)?.get(browserKey(profile))?.controller;
  return !controller || controller.connId === connId;
}

/**
 * Record deliberate input from a Gateway client; the Browser panel marks it on each request.
 * It keeps the holder's control from going idle.
 */
export function recordBrowserOperatorInput(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  connId: string | undefined,
): void {
  const controller = controls.get(state)?.get(browserKey(profile))?.controller;
  if (connId && controller?.connId === connId) {
    controller.lastInputAt = Date.now();
  }
}

/**
 * `available` is false when the request carries no Control UI connection, for example when the
 * Gateway forwards it to a browser node; the panel offers Take control only where it is true.
 */
type BrowserOperatorControlStatus = {
  available: boolean;
  controlled: boolean;
  byYou: boolean;
  privateSignIn?: true;
  privateTargetId?: string;
  reviewingLogin?: true;
  loginTargetId?: string;
};

export function readBrowserOperatorControl(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  connId: string | undefined,
  sessionKey?: string,
): BrowserOperatorControlStatus {
  const control = controls.get(state)?.get(browserKey(profile));
  const controller = control?.controller;
  const login = control?.loginRequest;
  const claim = login?.claim;
  const window = connId && controller?.connId === connId ? claim?.window : undefined;
  return {
    ...(sessionKey && login?.sessionKey === sessionKey && { loginTargetId: login.targetId }),
    ...(claim && { privateSignIn: true as const }),
    ...(window && { privateTargetId: window.view.id }),
    ...(window?.reviewing && { reviewingLogin: true as const }),
    available: connId !== undefined,
    controlled: controller !== undefined,
    byYou: controller !== undefined && controller.connId === connId,
  };
}

/** Give control to the requesting connection; a later taker replaces the current one. */
export function takeBrowserOperatorControl(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  requester: NonNullable<BrowserRequest["requester"]> & { connId: string },
): BrowserOperatorControlStatus {
  const control = profileControl(state, profile);
  if (control.controller?.connId === requester.connId) {
    control.controller.lastInputAt = Date.now();
    return readBrowserOperatorControl(state, profile, requester.connId);
  }
  if (control.loginRequest?.claim) {
    throw new Error(BROWSER_PRIVATE_SIGN_IN_MESSAGE);
  }
  control.controller?.release();
  const connId = requester.connId;
  const release = () => releaseBrowserOperatorControl(state, profile, connId);
  // A forgotten takeover must not block the agent for good: release after idle input.
  const checkIdle = () => {
    const controller = control.controller;
    if (controller?.connId !== connId) {
      return;
    }
    const idleFor = Date.now() - controller.lastInputAt;
    if (idleFor >= BROWSER_OPERATOR_CONTROL_IDLE_MS) {
      release();
    } else {
      timer = setTimeout(checkIdle, BROWSER_OPERATOR_CONTROL_IDLE_MS - idleFor);
      timer.unref?.();
    }
  };
  let timer = setTimeout(checkIdle, BROWSER_OPERATOR_CONTROL_IDLE_MS);
  timer.unref?.();
  requester.signal.addEventListener("abort", release, { once: true });
  control.controller = {
    connId,
    lastInputAt: Date.now(),
    release: () => {
      clearTimeout(timer);
      requester.signal.removeEventListener("abort", release);
      if (control.controller?.connId === connId) {
        control.controller = undefined;
        const login = control.loginRequest;
        if (login?.claim) {
          login.settle("cancelled");
          login.claim.window?.close();
        }
      }
    },
  };
  if (requester.signal.aborted) {
    release();
  }
  return readBrowserOperatorControl(state, profile, connId);
}

/** Release control held by this connection; another connection's control is left alone. */
export function releaseBrowserOperatorControl(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  connId: string | undefined,
): BrowserOperatorControlStatus {
  const controller = controls.get(state)?.get(browserKey(profile))?.controller;
  if (controller && controller.connId === connId) {
    controller.release();
  }
  return readBrowserOperatorControl(state, profile, connId);
}

export function browserControlPages(state: BrowserServerState, profile: ResolvedBrowserProfile) {
  return controls.get(state)?.get(browserKey(profile));
}

export function requestBrowserLogin(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  targetId: string,
  sessionKey: string,
  open: () => Promise<PrivateSignInWindow>,
  signal?: AbortSignal,
) {
  const control = profileControl(state, profile);
  if (control.loginRequest || control.controller) {
    throw new Error("Someone is already using this browser. Wait until they finish.");
  }
  const { promise, resolve } = createDeferred<BrowserLoginOutcome>();
  const cancel = () => {
    if (control.loginRequest?.claim) {
      control.controller?.release();
    } else {
      request.settle("cancelled");
    }
  };
  const request = {
    targetId,
    sessionKey,
    open,
    claimTimer: setTimeout(cancel, BROWSER_OPERATOR_CONTROL_IDLE_MS).unref(),
    settle: (status: BrowserLoginOutcome) => {
      clearTimeout(request.claimTimer);
      signal?.removeEventListener("abort", cancel);
      if (control.loginRequest === request) {
        control.loginRequest = undefined;
      }
      resolve(status);
    },
  };
  control.loginRequest = request;
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) {
    cancel();
  }
  return promise;
}

export function browserObservationSignal(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
) {
  const control = profileControl(state, profile);
  return (control.observations ??= new AbortController()).signal;
}

export async function beginBrowserPrivateSignIn(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  requester: NonNullable<BrowserRequest["requester"]> & { connId: string },
  sourceTargetId: string,
  sessionKey: string | undefined,
) {
  const control = profileControl(state, profile);
  const request = control.loginRequest;
  if (
    !sessionKey ||
    request?.sessionKey !== sessionKey ||
    request.targetId !== sourceTargetId ||
    request.claim ||
    requester.signal.aborted ||
    !requester.operatorUi ||
    !requester.isCurrent()
  ) {
    throw new Error(BROWSER_PRIVATE_SIGN_IN_MESSAGE);
  }
  takeBrowserOperatorControl(state, profile, requester);
  clearTimeout(request.claimTimer);
  const claim: LoginClaim = {};
  request.claim = claim;
  control.observations?.abort(new Error(BROWSER_PRIVATE_SIGN_IN_MESSAGE));
  control.observations = undefined;
  try {
    const window = await request.open();
    if (control.loginRequest !== request || !requester.isCurrent() || window.view.signal.aborted) {
      window.close();
      throw new PrivateSignInHandbackError("ended");
    }
    claim.window = window;
    window.view.signal.addEventListener(
      "abort",
      () => {
        if (control.loginRequest === request) {
          control.controller?.release();
        }
      },
      { once: true },
    );
    return readBrowserOperatorControl(state, profile, requester.connId);
  } catch (error) {
    if (control.loginRequest === request) {
      control.controller?.release();
    }
    throw error;
  }
}

export async function finishBrowserPrivateSignIn(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  requester: BrowserRequest["requester"],
  action: "finishLogin" | "resumeLogin" | "confirmLogin",
  targetId: unknown,
) {
  const control = controls.get(state)?.get(browserKey(profile));
  const login = control?.loginRequest;
  const claim = login?.claim;
  const window = claim?.window;
  if (!control || !login || !claim || !window || window.view.id !== targetId) {
    throw new PrivateSignInHandbackError("ended");
  }
  if (
    !requester?.operatorUi ||
    !requester.connId ||
    control.controller?.connId !== requester.connId ||
    !requester.isCurrent()
  ) {
    throw new PrivateSignInHandbackError("owner");
  }
  if (claim.pending || window.reviewing !== (action !== "finishLogin")) {
    throw new PrivateSignInHandbackError("changed");
  }
  claim.pending = true;
  try {
    if (action === "finishLogin") {
      await window.review();
    } else if (action === "resumeLogin") {
      await window.resume();
    } else {
      const signed = await window.confirm();
      if (control.loginRequest !== login || signed.signal.aborted || !requester.isCurrent()) {
        throw new PrivateSignInHandbackError("ended");
      }
      const signedPages = (control.signedPages ??= new Map());
      const id = login.targetId;
      const previous = signedPages.get(id);
      signedPages.set(id, signed);
      signed.signal.addEventListener(
        "abort",
        () => {
          if (signedPages.get(id) === signed) {
            signedPages.delete(id);
          }
        },
        { once: true },
      );
      login.settle("handed_back");
      control.controller?.release();
      void previous?.page
        .context()
        .browser()
        ?.close()
        .catch(() => {});
    }
    return readBrowserOperatorControl(state, profile, requester.connId);
  } finally {
    claim.pending = false;
  }
}
