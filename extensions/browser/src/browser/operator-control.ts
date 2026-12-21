import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import { interruptBrowserInput } from "../browser-runtime-state.js";
import { BrowserError } from "./errors.js";
import type { ResolvedBrowserProfile } from "./profile.types.js";
import type { BrowserRequest } from "./routes/types.js";
import type { BrowserServerState } from "./server-context.types.js";

export const BROWSER_OPERATOR_CONTROL_MESSAGE =
  "Browser input paused while the operator has control; wait until they release control in the Browser panel";
const BROWSER_OPERATOR_CONTROL_IDLE_MS = 5 * 60_000;
const TAB_INPUT_IDLE_MS = 4_000;

type ProfileControl = {
  controller?: { connId: string; lastInputAt: number; release: () => void };
  activeUntil: Map<string, number>;
};

const controls = new WeakMap<BrowserServerState, Map<string, ProfileControl>>();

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
    control = { activeUntil: new Map() };
    byProfile.set(browserKey(profile), control);
  }
  return control;
}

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

export function admitBrowserInput(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  connId: string | undefined,
): boolean {
  const controller = controls.get(state)?.get(browserKey(profile))?.controller;
  return !controller || controller.connId === connId;
}

export function recordBrowserOperatorInput(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  connId: string | undefined,
  targetId?: string,
): void {
  if (!connId) {
    return;
  }
  const { controller, activeUntil } = profileControl(state, profile);
  const now = Date.now();
  if (controller?.connId === connId) {
    controller.lastInputAt = now;
  } else if (targetId) {
    for (const [id, until] of activeUntil) {
      if (until <= now) {
        activeUntil.delete(id);
      }
    }
    activeUntil.set(targetId, now + TAB_INPUT_IDLE_MS);
    interruptBrowserInput(browserKey(profile), targetId);
  }
}

export async function waitForBrowserOperator(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  targetId: string,
  signal?: AbortSignal,
): Promise<{ browser: string; waited: boolean }> {
  const browser = browserKey(profile);
  const control = controls.get(state)?.get(browser);
  let waited = false;
  for (;;) {
    signal?.throwIfAborted();
    if (control?.controller) {
      throw new BrowserError(BROWSER_OPERATOR_CONTROL_MESSAGE, 409);
    }
    const remaining = (control?.activeUntil.get(targetId) ?? 0) - Date.now();
    if (remaining <= 0) {
      return { browser, waited };
    }
    waited = true;
    await sleepWithAbort(remaining, signal);
  }
}

type BrowserOperatorControlStatus = { available: boolean; controlled: boolean; byYou: boolean };

export function readBrowserOperatorControl(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  connId: string | undefined,
): BrowserOperatorControlStatus {
  const controller = controls.get(state)?.get(browserKey(profile))?.controller;
  return {
    available: connId !== undefined,
    controlled: controller !== undefined,
    byYou: controller !== undefined && controller.connId === connId,
  };
}

export function takeBrowserOperatorControl(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  requester: NonNullable<BrowserRequest["requester"]> & { connId: string },
): BrowserOperatorControlStatus {
  const control = profileControl(state, profile);
  control.activeUntil.clear();
  interruptBrowserInput(browserKey(profile));
  if (control.controller?.connId === requester.connId) {
    control.controller.lastInputAt = Date.now();
    return readBrowserOperatorControl(state, profile, requester.connId);
  }
  control.controller?.release();
  const connId = requester.connId;
  const release = () => releaseBrowserOperatorControl(state, profile, connId);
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
      }
    },
  };
  if (requester.signal.aborted) {
    release();
  }
  return readBrowserOperatorControl(state, profile, connId);
}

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
