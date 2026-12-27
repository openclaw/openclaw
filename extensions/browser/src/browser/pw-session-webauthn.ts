import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/security-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { Browser, BrowserContext, CDPSession } from "playwright-core";
import { redactCdpErrorText } from "./cdp.helpers.js";
import { processCommandUsesHeadlessChrome } from "./chrome.executables.js";
import { PASSKEY_DISMISSAL_MESSAGE } from "./errors.js";

const log = createSubsystemLogger("browser").child("webauthn");

const headlessGuardTimeoutMs = () =>
  resolveTimeoutMs("plugin.browser.headless-passkey-guard", 5_000);

const contextGuards = new WeakMap<BrowserContext, Promise<void>>();
export async function isHeadlessChromium(browser: Browser): Promise<boolean> {
  let session: CDPSession | undefined;
  let settled = false;
  const release = () => {
    void session?.detach().catch(() => {});
  };
  const unknown = (reason: string) => {
    log.warn(
      `Could not read the browser launch mode (${reason}). If it runs headless, a page that asks for a passkey ignores clicks and keys until the request ends or the page navigates away; use a headed profile for such sites.`,
    );
    return false;
  };
  try {
    return await raceWithTimeout(
      async () => {
        session = await browser.newBrowserCDPSession();
        if (settled) {
          release();
          return false;
        }
        const { commandLine } = await session.send("SystemInfo.getInfo");
        return processCommandUsesHeadlessChrome({ argv: null, text: commandLine });
      },
      headlessGuardTimeoutMs(),
      () => unknown(`no answer within ${headlessGuardTimeoutMs()} ms`),
      { ref: false },
    );
  } catch (err) {
    return unknown(redactCdpErrorText(formatErrorMessage(err)));
  } finally {
    settled = true;
    release();
  }
}

type PasskeyPageScope = {
  CredentialsContainer?: { prototype: CredentialsContainer };
  DOMException?: typeof DOMException;
};

function cancelModalPasskeyRequests(dismissalMessage: string): void {
  const scope: PasskeyPageScope = globalThis;
  const prototype = scope.CredentialsContainer?.prototype;
  const NotAllowed = scope.DOMException;
  if (!prototype || !NotAllowed) {
    return;
  }
  const nativeGet: CredentialsContainer["get"] = Reflect.get(prototype, "get");
  const nativeCreate: CredentialsContainer["create"] = Reflect.get(prototype, "create");
  const opensDialog = (options?: { publicKey?: unknown; mediation?: string }) =>
    Boolean(options?.publicKey) && options?.mediation !== "conditional";
  const dismissed = () => Promise.reject(new NotAllowed(dismissalMessage, "NotAllowedError"));
  const methods = {
    get(this: CredentialsContainer, ...args: [CredentialRequestOptions?]) {
      return opensDialog(args[0]) ? dismissed() : Reflect.apply(nativeGet, this, args);
    },
    create(this: CredentialsContainer, ...args: [CredentialCreationOptions?]) {
      return opensDialog(args[0]) ? dismissed() : Reflect.apply(nativeCreate, this, args);
    },
  };
  Object.assign(prototype, methods);
}

export function refuseHeadlessPasskeyDialogs(context: BrowserContext): Promise<void> {
  const existing = contextGuards.get(context);
  if (existing) {
    return existing;
  }
  const install = context.addInitScript(cancelModalPasskeyRequests, PASSKEY_DISMISSAL_MESSAGE).then(
    () => {
      for (const page of context.pages()) {
        for (const frame of page.frames()) {
          void frame
            .evaluate(cancelModalPasskeyRequests, PASSKEY_DISMISSAL_MESSAGE)
            .catch(() => {});
        }
      }
    },
    (err: unknown) => {
      contextGuards.delete(context);
      log.warn(`Passkey guard registration failed: ${redactCdpErrorText(formatErrorMessage(err))}`);
    },
  );
  const ready = raceWithTimeout(
    install,
    headlessGuardTimeoutMs(),
    () => {
      log.warn(
        "Passkey guard registration is still waiting on an open page after 5000 ms; continuing while it finishes.",
      );
    },
    { ref: false },
  );
  contextGuards.set(context, ready);
  return ready;
}

export async function guardHeadlessContexts(contexts: readonly BrowserContext[]): Promise<void> {
  await Promise.all(contexts.map(refuseHeadlessPasskeyDialogs));
}
