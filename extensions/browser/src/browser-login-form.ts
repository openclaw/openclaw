import { z } from "zod";
import { getBrowserControlState } from "./browser-control-state.js";
import { closeBrowserLogin } from "./browser-login.js";
import { type BrowserLoginRequest, browserLoginForSession } from "./browser-runtime-state.js";
import { isBrowserInputPaused } from "./browser-tool.operator-control.js";
import { resolveCdpControlPolicy } from "./browser/cdp-reachability-policy.js";
import { isLocalManagedProfile, resolveProfile } from "./browser/config.js";
import { assertBrowserNavigationAllowed } from "./browser/navigation-guard.js";
import { resolveBrowserNavigationPolicy } from "./browser/navigation-policy.js";
import { getPageForTargetId, withPageNavigationRequestGuard } from "./browser/pw-session.js";
import { withPageScopedCdpClient } from "./browser/pw-session.page-cdp.js";
import { stopTraceForPrivateEntry } from "./browser/pw-tools-core.trace.js";

const encrypted = z.string().regex(/^[A-Za-z0-9+/]{512}$/);
const submission = z.strictObject({
  id: z.string(),
  answers: z.tuple([encrypted, encrypted]),
});

async function siteForm(id: string, origin: string, answers?: string[]) {
  const world: typeof globalThis & {
    promptKey?: {
      id: string;
      form: HTMLFormElement;
      button: HTMLButtonElement | HTMLInputElement;
      action: string;
      layout: string;
      inputs: HTMLInputElement[];
      key: CryptoKeyPair;
    };
  } = globalThis;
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
  const destination = () => new URL(form.getAttribute("action") || location.href, document.baseURI);
  const action = destination().href;
  const allowed = () =>
    isSecureContext &&
    location.origin === origin &&
    form.isConnected &&
    button.form === form &&
    button.type === "submit" &&
    !button.disabled &&
    visible(button) &&
    inputs[1]?.autocomplete === "current-password" &&
    form.method === "post" &&
    destination().href === action &&
    (!form.target || form.target === "_self") &&
    new URL(action).origin === origin &&
    !document.querySelector("base[target]") &&
    !Array.from(form.elements).some((el) =>
      el.matches(
        '[formaction],[formmethod],[formtarget],[autocomplete~="new-password"],[autocomplete~="one-time-code"]',
      ),
    ) &&
    inputs.length === 2 &&
    ["text", "email"].includes(inputs[0]?.type ?? "") &&
    inputs[1]?.type === "password" &&
    inputs.every(
      (input) =>
        input.name &&
        input.form === form &&
        form.contains(input) &&
        visible(input) &&
        !input.matches(":disabled") &&
        !input.readOnly,
    );
  if (!allowed()) {
    return null;
  }
  const describe = () =>
    JSON.stringify([
      button.name,
      button.value,
      ...inputs.map((input) => [input.name, input.type, input.autocomplete]),
    ]);
  const layout = describe();
  const saved = world.promptKey;
  const same =
    saved?.id === id &&
    saved.form === form &&
    saved.button === button &&
    saved.action === action &&
    saved.layout === layout &&
    saved.inputs.length === inputs.length &&
    inputs.every((input, i) => input === saved.inputs[i]);
  const algorithm = { name: "RSA-OAEP", hash: "SHA-256" };
  if (!answers) {
    const key = same
      ? saved.key
      : await crypto.subtle.generateKey(
          { ...algorithm, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) },
          false,
          ["encrypt", "decrypt"],
        );
    world.promptKey = { id, form, button, action, layout, inputs, key };
    return (await crypto.subtle.exportKey("jwk", key.publicKey)).n;
  }
  if (!same || answers.length !== inputs.length) {
    return null;
  }
  delete world.promptKey;
  const values = await Promise.all(
    answers.map(async (text, i) =>
      new TextDecoder().decode(
        await crypto.subtle.decrypt(
          { name: algorithm.name, label: new TextEncoder().encode(id + ":" + i) },
          saved.key.privateKey,
          Uint8Array.from(atob(text), (c) => c.charCodeAt(0)),
        ),
      ),
    ),
  );
  if (!allowed() || layout !== describe()) {
    return null;
  }
  try {
    inputs.forEach((input, i) => {
      input.value = values[i] ?? "";
    });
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

function trackManualEntry(id: string) {
  const edited = new Set<HTMLInputElement>();
  const passwords = new WeakSet<HTMLInputElement>();
  const types = new MutationObserver((changes) => {
    for (const change of changes) {
      if (
        change.oldValue?.toLowerCase() === "password" &&
        change.target instanceof HTMLInputElement
      ) {
        passwords.add(change.target);
      }
    }
  });
  types.observe(document, {
    subtree: true,
    attributes: true,
    attributeFilter: ["type"],
    attributeOldValue: true,
  });
  const record = (event: Event) => {
    const input = event.composedPath()[0];
    if (!event.isTrusted || !(input instanceof HTMLInputElement)) {
      return;
    }
    const form = input.form;
    const password = Array.from(form?.elements ?? []).find(
      (element): element is HTMLInputElement =>
        element instanceof HTMLInputElement &&
        (passwords.has(element) ||
          element.matches(
            'input[type=password], [autocomplete~="current-password"], [autocomplete~="new-password"]',
          )),
    );
    const identity =
      form &&
      password &&
      ["text", "email"].includes(input.type) &&
      (input.matches('[name="email" i], [name="user" i], [name="login" i]') ||
        (password.matches('[autocomplete~="current-password"]') &&
          Boolean(input.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          Array.from(form.elements).filter(
            (element) =>
              element instanceof HTMLInputElement &&
              element !== password &&
              ["email", "text"].includes(element.type) &&
              element.checkVisibility(),
          ).length === 1));
    if (
      identity ||
      passwords.has(input) ||
      input.matches(
        'input[type=password], [autocomplete~="current-password"], [autocomplete~="new-password"], [autocomplete~="username"], [autocomplete~="one-time-code"], [name="username" i], [name="otp" i], [name="code" i]:is([type=tel],[type=number],[inputmode=numeric],[maxlength])',
      )
    ) {
      edited.add(input);
    }
  };
  document.addEventListener("input", record, true);
  document.addEventListener(
    id,
    () => {
      document.removeEventListener("input", record, true);
      types.disconnect();
      for (const input of edited) {
        if (input.isConnected) {
          input.value = "";
        }
      }
    },
    { once: true },
  );
}

export async function browserLoginForm(
  sessionKey: string,
  operation: "view" | "prepare" | "submit",
  body: unknown,
  assertCurrent: () => void,
  signal?: AbortSignal,
) {
  const login = browserLoginForSession(sessionKey);
  const submit = operation === "submit" ? submission.parse(body) : undefined;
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
  const { id, tab, origin } = login;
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
      if (!login.clearInputs) {
        const script = await page.addInitScript(trackManualEntry, id);
        const clear = async () => {
          await Promise.all(
            page.frames().map(async (frame) => {
              try {
                await frame.evaluate((key) => {
                  document.dispatchEvent(new Event(key));
                }, id);
              } catch (error) {
                if (!frame.isDetached() && !page.isClosed()) {
                  throw error;
                }
              }
            }),
          );
          await script.dispose();
        };
        try {
          await Promise.all(page.frames().map((frame) => frame.evaluate(trackManualEntry, id)));
          check();
          if (login.clearInputs) {
            await script.dispose();
          } else {
            login.clearInputs = clear;
          }
        } catch (error) {
          await clear();
          throw error;
        }
      }
      return null;
    }
    if (!isLocalManagedProfile(profile)) {
      return null;
    }
    const url = page.url();
    await assertBrowserNavigationAllowed({ url, signal, ...policy });
    if (new URL(url).origin !== origin) {
      return null;
    }
    const interact = async (answers?: string[]) =>
      withPageScopedCdpClient({
        page,
        signal,
        fn: async (send) => {
          const {
            frameTree: { frame },
          } = await send("Page.getFrameTree");
          if (
            frame.url !== page.url().split("#")[0] ||
            new URL(frame.url).origin !== origin ||
            frame.unreachableUrl
          ) {
            return null;
          }
          const { executionContextId } = await send("Page.createIsolatedWorld", {
            frameId: frame.id,
            worldName: "OpenClaw sign-in",
          });
          if (
            (await send("Page.getFrameTree")).frameTree.frame.loaderId !== frame.loaderId ||
            (await isBrowserInputPaused(tab.profile))
          ) {
            return null;
          }
          check();
          const { result } = await send("Runtime.callFunctionOn", {
            functionDeclaration: siteForm.toString(),
            executionContextId,
            awaitPromise: true,
            returnByValue: true,
            arguments: [{ value: id }, { value: origin }, { value: answers }],
          });
          return result.value;
        },
      });
    if (!submit) {
      const key = await interact();
      check();
      return typeof key === "string" ? { publicKey: key } : null;
    }
    const destination = await withPageNavigationRequestGuard({
      page,
      signal,
      ...policy,
      action: async () => {
        const navigation = page
          .waitForNavigation({ waitUntil: "load", timeout: 12000 })
          .catch(() => null);
        const action = await interact(submit.answers);
        if (typeof action !== "string") {
          return false;
        }
        const response = await navigation;
        if (!response?.ok() || response.request().method() !== "GET") {
          return false;
        }
        const loginStatus = await response.headerValue("set-login");
        if (
          loginStatus === "logged-out" ||
          (loginStatus !== "logged-in" && response.url() !== url.split("#")[0])
        ) {
          return false;
        }
        let request = response.request();
        for (let from = request.redirectedFrom(); from; from = request.redirectedFrom()) {
          if (new URL(request.url()).origin !== origin) {
            return false;
          }
          request = from;
        }
        return request.method() === "POST" && request.url() === action.split("#")[0]
          ? response.url()
          : null;
      },
    });
    check();
    if (!destination || page.url().split("#")[0] !== destination) {
      return null;
    }
    for (const frame of page.frames()) {
      if (
        await frame
          .locator(
            "input:not([type=search],[type=button],[type=submit],[type=reset],[type=checkbox],[type=radio]):visible, [role=alert]:visible",
          )
          .count()
      ) {
        return null;
      }
    }
    check();
    return page.url().split("#")[0] === destination ? { readyToCheck: true } : null;
  } finally {
    if (submit) {
      login.submitting = false;
      if (login.closed) {
        await closeBrowserLogin(tab.targetId);
      }
    }
  }
}
