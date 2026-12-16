import { z } from "zod";
import { getBrowserControlState } from "./browser-control-state.js";
import { closeBrowserLogin } from "./browser-login.js";
import { browserLoginForSession } from "./browser-runtime-state.js";
import { isBrowserInputPaused } from "./browser-tool.operator-control.js";
import { resolveCdpControlPolicy } from "./browser/cdp-reachability-policy.js";
import { isLocalManagedProfile, resolveProfile } from "./browser/config.js";
import { assertBrowserNavigationAllowed } from "./browser/navigation-guard.js";
import { resolveBrowserNavigationPolicy } from "./browser/navigation-policy.js";
import {
  ensureContextState,
  getPageForTargetId,
  withPageNavigationRequestGuard,
} from "./browser/pw-session.js";
import { withPageScopedCdpClient } from "./browser/pw-session.page-cdp.js";

const formSchema = z.object({
  fields: z
    .array(z.enum(["email", "username", "phone", "organization", "password", "code"]))
    .min(1)
    .max(6),
  publicKey: z.string().min(1),
});
const submission = z.strictObject({
  id: z.string(),
  answers: z.array(z.string().max(1024)).min(1).max(6),
});

async function siteForm(id: string, answers?: string[]) {
  const world: typeof globalThis & {
    promptKey?: {
      id: string;
      form: HTMLFormElement;
      action: string;
      layout: string;
      inputs: HTMLInputElement[];
      key: CryptoKeyPair;
    };
  } = globalThis;
  const forms = Array.from(document.forms).filter(
    (form) =>
      form.checkVisibility() &&
      form.querySelector(
        'input[type=password],input[type=email],input[type=tel],input[autocomplete~="email"],input[autocomplete~="one-time-code"],input[autocomplete~="username"]',
      ),
  );
  const form = forms[0];
  if (
    !isSecureContext ||
    !["https:", "http:"].includes(location.protocol) ||
    forms.length !== 1 ||
    !form ||
    form.method !== "post" ||
    (form.target && form.target !== "_self") ||
    new URL(form.action).origin !== location.origin ||
    document.querySelector("base[target],iframe") ||
    form.querySelector(
      '[formaction],[formmethod],[formtarget],input[autocomplete~="new-password"],textarea,select',
    )
  ) {
    return null;
  }
  const inputs = Array.from(form.elements).filter(
    (el): el is HTMLInputElement =>
      el instanceof HTMLInputElement &&
      !el.disabled &&
      el.type !== "hidden" &&
      el.type !== "submit" &&
      el.type !== "checkbox",
  );
  const fields = inputs.map((input) => {
    if (
      !input.name ||
      input.readOnly ||
      !input.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
      !input.getClientRects().length ||
      !form.contains(input)
    ) {
      return null;
    }
    if (input.autocomplete === "one-time-code") {
      return "code";
    }
    if (input.type === "password") {
      return "password";
    }
    if (input.type === "email" || input.autocomplete === "email") {
      return "email";
    }
    if (input.type === "tel" || input.autocomplete === "tel") {
      return "phone";
    }
    if (input.autocomplete === "organization") {
      return "organization";
    }
    if (input.type === "text") {
      return "username";
    }
    return null;
  });
  if (!fields.length || fields.includes(null) || new Set(fields).size !== fields.length) {
    return null;
  }
  const action = form.action;
  const layout = JSON.stringify(
    inputs.map((input) => [input.name, input.type, input.autocomplete]),
  );
  const saved = world.promptKey;
  const same =
    saved?.id === id &&
    saved.form === form &&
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
    world.promptKey = { id, form, action, layout, inputs, key };
    return { fields, publicKey: (await crypto.subtle.exportKey("jwk", key.publicKey)).n };
  }
  if (!same || answers.length !== inputs.length) {
    return null;
  }
  delete world.promptKey;
  const values = await Promise.all(
    answers.map(async (text, i) =>
      new TextDecoder().decode(
        await crypto.subtle.decrypt(
          { name: algorithm.name, label: new TextEncoder().encode(String(fields[i])) },
          saved.key.privateKey,
          Uint8Array.from(atob(text), (c) => c.charCodeAt(0)),
        ),
      ),
    ),
  );
  if (
    !form.isConnected ||
    form.action !== action ||
    form.method !== "post" ||
    (form.target && form.target !== "_self") ||
    document.querySelector("base[target]") ||
    inputs.some((input) => input.form !== form) ||
    layout !== JSON.stringify(inputs.map((input) => [input.name, input.type, input.autocomplete]))
  ) {
    return null;
  }
  try {
    inputs.forEach((input, i) => {
      input.value = values[i] ?? "";
    });
    if (!form.checkValidity()) {
      return null;
    }
    form.requestSubmit();
    return true;
  } finally {
    for (const input of inputs) {
      input.value = "";
    }
  }
}

export async function browserLoginForm(
  sessionKey: string,
  body: unknown,
  assertCurrent: () => void,
  signal?: AbortSignal,
) {
  const login = browserLoginForSession(sessionKey);
  const submit = body === undefined ? undefined : submission.parse(body);
  if (!login || login.closed) {
    return null;
  }
  const { id, tab } = login;
  const fallback = { id };
  if (login.sending || login.submitting || (submit && submit.id !== id)) {
    throw new Error("Request ended");
  }
  const state = getBrowserControlState();
  const profile = state && resolveProfile(state.resolved, tab.profile);
  if (!state || !profile || !isLocalManagedProfile(profile)) {
    return fallback;
  }
  const policy = resolveBrowserNavigationPolicy(state, profile);
  const check = () => {
    assertCurrent();
    if (
      login.closed ||
      login.sending ||
      browserLoginForSession(sessionKey) !== login ||
      state !== getBrowserControlState()
    ) {
      throw new Error("Request ended");
    }
  };
  let context: ReturnType<typeof ensureContextState> | undefined;
  if (submit) {
    login.submitting = true;
  }
  try {
    const page = await getPageForTargetId({
      cdpUrl: profile.cdpUrl,
      cdpPolicy: resolveCdpControlPolicy(profile, state.resolved.ssrfPolicy),
      targetId: tab.targetId,
    });
    check();
    const recording = ensureContextState(page.context());
    if (recording.traceActive || recording.traceStarting) {
      return { id, recording: true };
    }
    if (submit) {
      context = recording;
      context.submissions = (context.submissions ?? 0) + 1;
    }
    const url = page.url();
    await assertBrowserNavigationAllowed({ url, signal, ...policy });
    const origin = new URL(url).origin;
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
            arguments: [{ value: id }, { value: answers }],
          });
          return result.value;
        },
      });
    if (!submit) {
      const form = formSchema.safeParse(await interact());
      check();
      return form.success ? { id, origin, ...form.data } : fallback;
    }
    await withPageNavigationRequestGuard({
      page,
      signal,
      ...policy,
      action: async () => {
        const navigation = page
          .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 10000 })
          .catch(() => null);
        if ((await interact(submit.answers)) !== true || !(await navigation)?.ok()) {
          throw new Error("Check the tab");
        }
      },
    });
    check();
    if (new URL(page.url()).origin !== origin) {
      return fallback;
    }
    const next = formSchema.safeParse(await interact());
    check();
    if (next.success) {
      return { id, origin, ...next.data };
    }
    if (
      await page
        .locator(
          'form:visible, input:not([type=hidden],[type=search]):visible, iframe, [role="dialog"]:visible',
        )
        .count()
    ) {
      return fallback;
    }
    return { id, origin, submitted: true };
  } catch (error) {
    check();
    if (submit) {
      throw error;
    }
    return fallback;
  } finally {
    if (submit) {
      if (context?.submissions) {
        context.submissions--;
      }
      login.submitting = false;
      if (login.closed) {
        await closeBrowserLogin(tab.targetId);
      }
    }
  }
}
