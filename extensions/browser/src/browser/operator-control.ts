import { randomUUID } from "node:crypto";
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
  incomplete: "Finish signing in, then hand the page back.",
  originalSite: "Return to the site where you started signing in, then hand the page back.",
  noSession:
    "Finish signing in first. If you’re already signed in, cancel and use another sign-in method.",
  restore: "This site couldn’t keep you signed in. Cancel and use another sign-in method.",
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
type PrivateSignIn = {
  sourceTargetId: string;
  privateTargetId: string;
  view?: PrivateBrowserPage;
  close: () => void;
  finish?: () => Promise<PrivateBrowserPage>;
};

export type PrivateSignInWindow = Required<Pick<PrivateSignIn, "view" | "finish" | "close">>;

type ProfileControl = {
  loginRequest?: {
    targetId: string;
    sessionKey: string;
    open: () => Promise<PrivateSignInWindow>;
    claimTimer: NodeJS.Timeout;
    settle: (status: BrowserLoginOutcome) => void;
  };
  observations?: AbortController;
  privateSignIn?: PrivateSignIn;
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
  return {
    ...(sessionKey &&
      control?.loginRequest?.sessionKey === sessionKey && {
        loginTargetId: control.loginRequest.targetId,
      }),
    ...(control?.privateSignIn && {
      privateSignIn: true as const,
      ...(controller?.connId === connId &&
        connId && { privateTargetId: control.privateSignIn.privateTargetId }),
    }),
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
  if (control.privateSignIn) {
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
        const pending = control.privateSignIn;
        control.privateSignIn = undefined;
        if (pending) {
          control.loginRequest?.settle("cancelled");
          pending.close();
        }
        control.controller = undefined;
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
    if (control.privateSignIn) {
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
    control.privateSignIn ||
    !requester.operatorUi ||
    !requester.isCurrent()
  ) {
    throw new Error(BROWSER_PRIVATE_SIGN_IN_MESSAGE);
  }
  takeBrowserOperatorControl(state, profile, requester);
  clearTimeout(request.claimTimer);
  const pending: PrivateSignIn = {
    privateTargetId: `private-sign-in-${randomUUID()}`,
    sourceTargetId,
    close: () => {},
  };
  control.privateSignIn = pending;
  control.observations?.abort(new Error(BROWSER_PRIVATE_SIGN_IN_MESSAGE));
  control.observations = undefined;
  try {
    const resource = await request.open();
    if (control.privateSignIn !== pending || !requester.isCurrent()) {
      resource.close();
      throw new Error("Private sign-in ended. Open it again to continue.");
    }
    Object.assign(pending, resource);
    resource.view.signal.addEventListener(
      "abort",
      () => {
        if (control.privateSignIn === pending) {
          control.controller?.release();
        }
      },
      { once: true },
    );
    return readBrowserOperatorControl(state, profile, requester.connId);
  } catch (error) {
    if (control.privateSignIn === pending) {
      control.controller?.release();
    }
    throw error;
  }
}

export async function finishBrowserPrivateSignIn(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  requester: BrowserRequest["requester"],
) {
  const control = controls.get(state)?.get(browserKey(profile));
  const session = control?.privateSignIn;
  if (
    !session?.finish ||
    !requester?.operatorUi ||
    !requester.connId ||
    control?.controller?.connId !== requester.connId ||
    !requester.isCurrent()
  ) {
    throw new PrivateSignInHandbackError("owner");
  }
  const finish = session.finish;
  session.finish = undefined;
  try {
    const signed = await finish();
    if (control.privateSignIn !== session || signed.signal.aborted) {
      throw new PrivateSignInHandbackError("ended");
    }
    const signedPages = (control.signedPages ??= new Map());
    const previous = signedPages.get(session.sourceTargetId);
    signedPages.set(session.sourceTargetId, signed);
    signed.signal.addEventListener(
      "abort",
      () => {
        if (signedPages.get(session.sourceTargetId) === signed) {
          signedPages.delete(session.sourceTargetId);
        }
      },
      { once: true },
    );
    control.privateSignIn = undefined;
    control.loginRequest?.settle("handed_back");
    control.controller?.release();
    if (previous) {
      void previous.page
        .context()
        .browser()
        ?.close()
        .catch(() => {});
    }
    return readBrowserOperatorControl(state, profile, requester.connId);
  } catch (error) {
    session.finish = finish;
    throw error;
  }
}
