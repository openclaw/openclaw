import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { z } from "zod";
import { getBrowserControlState } from "./browser-control-state.js";
import { type BrowserLoginRequest, browserLoginForSession } from "./browser-runtime-state.js";
import { isBrowserInputPaused } from "./browser-tool.operator-control.js";
import { resolveCdpControlPolicy } from "./browser/cdp-reachability-policy.js";
import { isLocalManagedProfile, resolveProfile } from "./browser/config.js";
import { assertBrowserNavigationAllowed } from "./browser/navigation-guard.js";
import { resolveBrowserNavigationPolicy } from "./browser/navigation-policy.js";
import {
  getPageForTargetId,
  respondToObservedDialogOnPage,
  withPageNavigationRequestGuard,
} from "./browser/pw-session.js";
import { stopTraceForPrivateEntry } from "./browser/pw-tools-core.trace.js";
import { SNAPSHOT_FIELD_POLICY } from "./browser/sensitive-field-values.js";

const logger = createSubsystemLogger("browser");

const submissionSchema = z.strictObject({
  id: z.string().min(1),
  username: z.string().min(1),
  password: z.string().min(1),
});

const POST_LOGIN_BLOCKER_SELECTOR =
  'input[type="password"]:visible, input[autocomplete~="one-time-code"]:visible, input[name="otp" i]:visible, input[name="code" i]:visible, input[name="totp" i]:visible, [role="alert"]:visible';

const PASSWORD_INPUT_SELECTOR = `input[type="password"], input[${SNAPSHOT_FIELD_POLICY.passwordMarker}], input[autocomplete~="current-password"], input[autocomplete~="new-password"], input[name="pass" i], input[name*="password" i], input[name*="passwd" i], input[name*="passcode" i], input[name*="passphrase" i]`;
const VERIFICATION_INPUT_SELECTOR =
  'input[autocomplete~="one-time-code"], input[name="totp" i], input[name="otp" i], input[name="code" i]:is([type="tel"],[type="number"],[inputmode="numeric"],[maxlength])';

function interactWithLoginForm(params: {
  origin: string;
  values?: { username: string; password: string };
}): string | null {
  const { origin, values } = params;
  const visible = (el: Element) =>
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    el.getClientRects().length > 0;
  const forms = Array.from(document.forms).filter((form) =>
    Array.from(form.elements).some(
      (el) => el instanceof HTMLInputElement && el.type === "password" && visible(el),
    ),
  );
  const form = forms[0];
  if (!form || forms.length !== 1) {
    return null;
  }
  const inputs = Array.from(form.elements).filter(
    (el): el is HTMLInputElement =>
      el instanceof HTMLInputElement &&
      !["hidden", "submit", "button", "checkbox", "reset"].includes(el.type) &&
      visible(el),
  );
  const buttons = Array.from(form.elements).filter(
    (el): el is HTMLInputElement | HTMLButtonElement =>
      (el instanceof HTMLInputElement || el instanceof HTMLButtonElement) &&
      el.type === "submit" &&
      visible(el) &&
      !el.disabled,
  );
  const button = buttons[0];
  if (!button || buttons.length !== 1) {
    return null;
  }
  const [userInput, passwordInput] = inputs;
  const action = new URL(form.getAttribute("action") || location.href, document.baseURI).href;
  const allowed =
    isSecureContext &&
    location.origin === origin &&
    form.method === "post" &&
    (!form.target || form.target === "_self") &&
    new URL(action).origin === origin &&
    !document.querySelector("base[target]") &&
    !Array.from(form.elements).some((el) =>
      el.matches(
        '[formaction],[formmethod],[formtarget],[autocomplete~="new-password"],[autocomplete~="one-time-code"]',
      ),
    ) &&
    inputs.length === 2 &&
    Boolean(userInput && passwordInput) &&
    ["text", "email"].includes(userInput?.type ?? "") &&
    passwordInput?.type === "password" &&
    inputs.every(
      (input) =>
        input.name &&
        input.form === form &&
        form.contains(input) &&
        !input.matches(":disabled") &&
        !input.readOnly,
    );
  if (!allowed || !userInput || !passwordInput) {
    return null;
  }
  if (!values) {
    return action;
  }
  const assign = (input: HTMLInputElement, value: string) => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    if (valueSetter?.set) {
      valueSetter.set.call(input, value);
    } else {
      input.value = value;
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  try {
    assign(userInput, values.username);
    assign(passwordInput, values.password);
    if (!form.checkValidity()) {
      return null;
    }
    form.requestSubmit(button);
    return action;
  } finally {
    for (const input of inputs) {
      input.value = "";
    }
  }
}

async function loginPage(tab: BrowserLoginRequest["tab"]) {
  const state = getBrowserControlState();
  const profile = state && resolveProfile(state.resolved, tab.profile);
  if (!state || !profile) {
    throw new Error("Tab unavailable");
  }
  const page = await getPageForTargetId({
    cdpUrl: profile.cdpUrl,
    cdpPolicy: resolveCdpControlPolicy(profile, state.resolved.ssrfPolicy),
    targetId: tab.targetId,
  });
  return { page, state, profile };
}

export async function clearLoginInputs(tab: BrowserLoginRequest["tab"]): Promise<void> {
  try {
    const { page } = await loginPage(tab);
    await Promise.all(
      page.frames().map((frame) =>
        frame
          .evaluate(
            ({ passwords, codes }) => {
              for (const el of document.querySelectorAll<HTMLInputElement>(passwords)) {
                const user = el.form?.querySelector<HTMLInputElement>(
                  'input[type="email"],input[autocomplete~="username"],input[name="user" i],input[name="username" i],input[name="email" i],input[name="login" i]',
                );
                if (user) {
                  user.value = "";
                }
                el.value = "";
              }
              for (const code of document.querySelectorAll<HTMLInputElement>(codes)) {
                code.value = "";
              }
            },
            { passwords: PASSWORD_INPUT_SELECTOR, codes: VERIFICATION_INPUT_SELECTOR },
          )
          .catch(() => {}),
      ),
    );
  } catch {
    logger.warn("Could not clear sign-in inputs before handing back the tab.");
  }
}

export async function browserLoginForm(
  sessionKey: string,
  operation: "view" | "prepare" | "submit",
  body: unknown,
  assertCurrent: () => void,
  signal?: AbortSignal,
  onClosed?: () => Promise<void>,
) {
  const login = browserLoginForSession(sessionKey);
  const parsed = operation === "submit" ? submissionSchema.safeParse(body) : undefined;
  if (parsed && !parsed.success) {
    throw new Error("Invalid sign-in submission.");
  }
  const submit = parsed?.data;
  if (
    !login ||
    login.closed ||
    login.sending ||
    login.submitting ||
    (operation !== "view" && login.manual) ||
    (submit && submit.id !== login.id)
  ) {
    throw new Error("Request ended");
  }
  const { tab, origin } = login;
  if (submit) {
    login.submitting = true;
  }
  try {
    const { page, profile, state } = await loginPage(tab);
    const policy = resolveBrowserNavigationPolicy(state, profile);
    const check = () => {
      assertCurrent();
      if (
        login.closed ||
        login.sending ||
        (operation !== "view" && login.manual) ||
        (operation === "view" && login.submitting) ||
        browserLoginForSession(sessionKey) !== login ||
        state !== getBrowserControlState()
      ) {
        throw new Error("Request ended");
      }
    };
    check();
    await stopTraceForPrivateEntry(page.context());
    check();
    if (operation === "view") {
      return null;
    }
    if (!isLocalManagedProfile(profile)) {
      return null;
    }
    const url = page.url();
    await assertBrowserNavigationAllowed({ url, signal, ...policy });
    if (URL.parse(url)?.origin !== origin || (await isBrowserInputPaused(tab.profile))) {
      return null;
    }
    check();
    if (!submit) {
      const action = await page.evaluate(interactWithLoginForm, { origin });
      check();
      return typeof action === "string" ? { canSubmit: true } : null;
    }
    const navigated = await withPageNavigationRequestGuard({
      page,
      signal,
      ...policy,
      action: async () => {
        const navigation = page
          .waitForNavigation({ waitUntil: "load", timeout: 12000 })
          .catch(() => null);
        let interrupted = false;
        const dismiss = () => {
          interrupted = true;
          void respondToObservedDialogOnPage({ page, accept: false }).catch(() => {});
        };
        page.on("dialog", dismiss);
        const action = await page
          .evaluate(interactWithLoginForm, {
            origin,
            values: { username: submit.username, password: submit.password },
          })
          .finally(() => page.off("dialog", dismiss));
        if (interrupted || typeof action !== "string") {
          return false;
        }
        const response = await navigation;
        if (!response?.ok() || response.request().method() !== "GET") {
          return false;
        }
        if ((await response.headerValue("set-login")) === "logged-out") {
          return false;
        }
        for (
          let request: ReturnType<typeof response.request> | null = response.request();
          request;
          request = request.redirectedFrom()
        ) {
          if (URL.parse(request.url())?.origin !== origin) {
            return false;
          }
        }
        return true;
      },
    });
    check();
    if (!navigated || URL.parse(page.url())?.origin !== origin) {
      return null;
    }
    for (const frame of page.frames()) {
      if (await frame.locator(POST_LOGIN_BLOCKER_SELECTOR).count()) {
        return null;
      }
    }
    check();
    return URL.parse(page.url())?.origin === origin ? { readyToCheck: true } : null;
  } finally {
    if (submit) {
      login.submitting = false;
      if (login.closed) {
        await onClosed?.();
      }
    }
  }
}
