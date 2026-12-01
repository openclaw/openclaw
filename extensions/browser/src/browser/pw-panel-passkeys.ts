import type { Frame, Page } from "playwright-core";
import { PASSKEY_DISMISSAL_MESSAGE } from "./errors.js";

type PanelPasskeyWindow = Window & {
  __openclawPasskeyPending?: (pending: boolean) => Promise<void>;
  __openclawDismissPasskey?: () => boolean;
};

// Chrome doesn't expose its native passkey dialog to CDP. Keep the native operation,
// adding only a signal that an explicit panel gesture can abort, like host Cancel.
function observePasskeys(dismissalMessage: string): void {
  const scope: PanelPasskeyWindow = window;
  const prototype = globalThis.CredentialsContainer?.prototype;
  if (scope["__openclawDismissPasskey"]) {
    return;
  }
  // A new document replaces any pending request in this frame. History updates do not.
  void scope["__openclawPasskeyPending"]?.(false).catch(() => {});
  if (!prototype) {
    return;
  }
  const pending = new Set<AbortController>();
  const notify = () => void scope["__openclawPasskeyPending"]?.(pending.size > 0).catch(() => {});
  scope["__openclawDismissPasskey"] = () => {
    for (const controller of pending) {
      controller.abort(new DOMException(dismissalMessage, "NotAllowedError"));
    }
    return pending.size > 0;
  };
  for (const method of ["get", "create"] as const) {
    const native: CredentialsContainer["get"] = Reflect.get(prototype, method);
    const wrapped = function (
      this: CredentialsContainer,
      ...args: [CredentialRequestOptions?]
    ): Promise<Credential | null> {
      const options = args[0];
      if (
        !options?.publicKey ||
        options.mediation === "conditional" ||
        options.mediation === "silent"
      ) {
        return Reflect.apply(native, this, args);
      }
      const controller = new AbortController();
      const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      const result = Reflect.apply(native, this, [
        Object.create(options, { signal: { value: signal } }),
      ]);
      pending.add(controller);
      if (pending.size === 1) {
        notify();
      }
      return result.finally(() => {
        pending.delete(controller);
        if (!pending.size) {
          notify();
        }
      });
    };
    Object.defineProperty(prototype, method, { value: wrapped });
  }
}

type Observation = {
  frames: Set<Frame>;
  listeners: Set<(pending: boolean) => void>;
  ready: Promise<void>;
};
const observations = new WeakMap<Page, Observation>();

export async function watchPanelPasskeys(
  page: Page,
  listener: (pending: boolean) => void,
): Promise<() => void> {
  let state = observations.get(page);
  if (!state) {
    const frames = new Set<Frame>();
    const listeners = new Set<(pending: boolean) => void>();
    const change = (frame: Frame, pending: boolean) => {
      const previous = frames.size > 0;
      if (pending) {
        frames.add(frame);
      } else {
        frames.delete(frame);
      }
      const current = frames.size > 0;
      if (previous !== current) {
        for (const callback of listeners) {
          callback(current);
        }
      }
    };
    const forget = (frame: Frame) => change(frame, false);
    const ready = (async () => {
      await page.exposeBinding("__openclawPasskeyPending", ({ frame }, pending: unknown) =>
        change(frame, pending === true),
      );
      page.on("framedetached", forget);
      await page.addInitScript(observePasskeys, PASSKEY_DISMISSAL_MESSAGE);
      await Promise.all(
        page
          .frames()
          .map((frame) =>
            frame.evaluate(observePasskeys, PASSKEY_DISMISSAL_MESSAGE).catch(() => {}),
          ),
      );
    })();
    state = { frames, listeners, ready };
    observations.set(page, state);
  }
  await state.ready;
  state.listeners.add(listener);
  listener(state.frames.size > 0);
  return () => state.listeners.delete(listener);
}

export async function dismissPanelPasskey(page: Page): Promise<boolean> {
  const frames = observations.get(page)?.frames;
  if (!frames?.size) {
    return false;
  }
  const dismissed = await Promise.all(
    Array.from(frames, (frame) =>
      frame
        .evaluate(() => {
          const scope: PanelPasskeyWindow = window;
          return scope["__openclawDismissPasskey"]?.() === true;
        })
        .catch(() => false),
    ),
  );
  return dismissed.includes(true);
}
