import { createSignal } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { webKitHostWindow } from "../../app/native-webkit-bridge.ts";
import { getSafeLocalStorage } from "../../local-storage.ts";
import {
  openExternalUrlSafe,
  reserveExternalWindowForDeferredNavigation,
} from "../open-external-url.ts";
import { listen } from "../reactive/listener.ts";
import { showToast } from "../toast.ts";
import { resolveUiTimeoutMs } from "../ui-timeouts.ts";
import { browserSignOutUrl, signedInIssuer } from "./browser-sign-out.ts";
import {
  OPENCLAW_ID_CALLBACK_KEY_PREFIX,
  OPENCLAW_ID_CALLBACK_PATH,
  type OpenClawIdCallbackMessage,
} from "./callback-contract.ts";
import type { OpenClawIdSignedIn } from "./types.ts";

const STORAGE_KEY = "openclaw.openclawId.account";
const SIGN_OUT_KEY = "openclaw.openclawId.signedOut";
const RETURN_KEY = "openclaw.openclawId.returnBase";
const ISSUER_KEY = "openclaw.openclawId.issuer";
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

const nextSignOutEpoch = () => `${Date.now()}:${Math.random()}`;

function readStored(): OpenClawIdSignedIn | null {
  try {
    const raw = getSafeLocalStorage()?.getItem(STORAGE_KEY);
    // SAFETY: idToken and exp are checked below before the value is used.
    const value = raw ? (JSON.parse(raw) as OpenClawIdSignedIn) : null;
    return value && typeof value.idToken === "string" && value.exp * 1000 > Date.now() + 60_000
      ? value
      : null;
  } catch {
    return null;
  }
}

let currentAccount = readStored();
let accountEpoch = getSafeLocalStorage()?.getItem(SIGN_OUT_KEY);
const [account, setAccount] = createSignal<OpenClawIdSignedIn | null>(currentAccount);
const accountListeners = new Set<(value: OpenClawIdSignedIn | null) => void>();

function publishAccount(value: OpenClawIdSignedIn | null): void {
  currentAccount = value;
  accountEpoch = getSafeLocalStorage()?.getItem(SIGN_OUT_KEY);
  setAccount(value);
  accountListeners.forEach((listener) => listener(value));
}
listen(window, "storage", (event) => {
  if (event.key === SIGN_OUT_KEY || event.key === null) {
    publishAccount(null);
  } else if (event.key === STORAGE_KEY) {
    publishAccount(readStored());
  }
});

if (new URL(window.location.href).searchParams.get("openclaw_id_signed_out") === "1") {
  getSafeLocalStorage()?.removeItem(STORAGE_KEY);
  getSafeLocalStorage()?.setItem(SIGN_OUT_KEY, nextSignOutEpoch());
  publishAccount(null);
  const clean = new URL(window.location.href);
  clean.searchParams.delete("openclaw_id_signed_out");
  window.history.replaceState(null, "", clean.href);
}

export function subscribeOpenClawIdAccount(listener: (value: OpenClawIdSignedIn | null) => void) {
  accountListeners.add(listener);
  return () => {
    accountListeners.delete(listener);
  };
}

export function openClawIdAccount(): OpenClawIdSignedIn | null {
  account();
  const current = currentAccount;
  if (getSafeLocalStorage()?.getItem(SIGN_OUT_KEY) !== accountEpoch) {
    return null;
  }
  if (current && current.exp * 1000 <= Date.now() + 60_000) {
    return null;
  }
  return current;
}

export function signOutOfOpenClawId(): void {
  const signedIn = currentAccount;
  const returnTo = getSafeLocalStorage()?.getItem(RETURN_KEY) ?? `${window.location.origin}/`;
  const issuer = getSafeLocalStorage()?.getItem(ISSUER_KEY);
  try {
    getSafeLocalStorage()?.removeItem(STORAGE_KEY);
    getSafeLocalStorage()?.setItem(SIGN_OUT_KEY, nextSignOutEpoch());
  } finally {
    publishAccount(null);
  }
  if (signedIn) {
    try {
      window.location.assign(
        browserSignOutUrl(issuer ?? signedInIssuer(signedIn.idToken), returnTo),
      );
    } catch {
      showToast({
        severity: "warning",
        message:
          "You are signed out here, but OpenClaw ID sign-out could not finish. Open OpenClaw ID to sign out there.",
      });
    }
  }
}

function keep(signedIn: OpenClawIdSignedIn): void {
  getSafeLocalStorage()?.setItem(STORAGE_KEY, JSON.stringify(signedIn));
  publishAccount(signedIn);
}

function openClawIdRedirectUri(basePath: string): string {
  return `${window.location.origin}${basePath.replace(/\/+$/, "")}${OPENCLAW_ID_CALLBACK_PATH}`;
}

function awaitCallback(state: string): Promise<OpenClawIdCallbackMessage> {
  const key = `${OPENCLAW_ID_CALLBACK_KEY_PREFIX}${state}`;
  return new Promise<OpenClawIdCallbackMessage>((resolve, reject) => {
    let stopListening = () => {};
    const stop = () => {
      window.clearTimeout(timer);
      stopListening();
      getSafeLocalStorage()?.removeItem(key);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== key || !event.newValue) {
        return;
      }
      stop();
      try {
        // SAFETY: this key is written only by the sign-in callback page with this message shape.
        resolve(JSON.parse(event.newValue) as OpenClawIdCallbackMessage);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const timer = window.setTimeout(
      () => {
        stop();
        reject(new Error("Sign-in timed out. Try again."));
      },
      resolveUiTimeoutMs("ui.openclaw-id.sign-in", SIGN_IN_TIMEOUT_MS),
    );
    stopListening = listen(window, "storage", onStorage);
  });
}

function centeredPopupFeatures(size: { width: number; height: number }): string {
  const width = Math.min(size.width, window.screen.availWidth);
  const height = Math.min(size.height, window.screen.availHeight);
  const left = Math.round(window.screenX + (window.outerWidth - width) / 2);
  const top = Math.round(window.screenY + (window.outerHeight - height) / 2);
  return `popup,width=${width},height=${height},left=${left},top=${top}`;
}

export async function signInWithOpenClawId(params: {
  client: GatewayBrowserClient;
  basePath: string;
}): Promise<OpenClawIdSignedIn> {
  const signOutGeneration = getSafeLocalStorage()?.getItem(SIGN_OUT_KEY);
  const assertCurrent = () => {
    if (getSafeLocalStorage()?.getItem(SIGN_OUT_KEY) !== signOutGeneration) {
      throw new Error("You signed out while sign-in was in progress. Start again.");
    }
  };
  const nativeHandler = webKitHostWindow()?.webkit?.messageHandlers?.openclawIdSignIn;
  const nativeSignIn = nativeHandler?.postMessage.bind(nativeHandler);
  const popup = nativeSignIn
    ? null
    : reserveExternalWindowForDeferredNavigation({
        popup: centeredPopupFeatures({ width: 520, height: 720 }),
      });
  try {
    const started = await params.client.request<{ authorizationUrl: string; state: string }>(
      "openclawId.authority",
      { action: "account_begin", redirectUri: openClawIdRedirectUri(params.basePath) },
    );
    assertCurrent();
    getSafeLocalStorage()?.setItem(ISSUER_KEY, new URL(started.authorizationUrl).origin);
    let returned: OpenClawIdCallbackMessage;
    if (nativeSignIn) {
      returned = await nativeSignIn({ authorizationUrl: started.authorizationUrl });
    } else {
      if (popup) {
        popup.location.href = started.authorizationUrl;
      } else {
        openExternalUrlSafe(started.authorizationUrl);
      }
      returned = await awaitCallback(started.state);
    }
    assertCurrent();
    if (returned.error || !returned.code) {
      throw new Error("Sign-in did not finish. Try again.");
    }
    const done = await params.client.request<{
      account: Omit<OpenClawIdSignedIn, "idToken">;
      idToken: string;
    }>("openclawId.authority", {
      action: "account_complete",
      state: started.state,
      code: returned.code,
    });
    const signedIn = { ...done.account, idToken: done.idToken };
    assertCurrent();
    getSafeLocalStorage()?.setItem(
      RETURN_KEY,
      `${window.location.origin}${params.basePath.replace(/\/+$/, "")}/`,
    );
    keep(signedIn);
    return signedIn;
  } catch (error) {
    popup?.close();
    throw error;
  }
}

export function readOpenClawIdSignOutGeneration(): string | null | undefined {
  return getSafeLocalStorage()?.getItem(SIGN_OUT_KEY);
}

export function keepOpenClawIdDeviceSignIn(
  signedIn: OpenClawIdSignedIn,
  issuerOrigin: string,
  basePath: string,
): void {
  getSafeLocalStorage()?.setItem(ISSUER_KEY, issuerOrigin);
  getSafeLocalStorage()?.setItem(
    RETURN_KEY,
    `${window.location.origin}${basePath.replace(/\/+$/, "")}/`,
  );
  keep(signedIn);
}

export function guardOpenClawIdAccount(signedIn: OpenClawIdSignedIn): () => void {
  const epoch = getSafeLocalStorage()?.getItem(SIGN_OUT_KEY);
  return () => {
    if (
      openClawIdAccount()?.idToken !== signedIn.idToken ||
      readStored()?.idToken !== signedIn.idToken ||
      getSafeLocalStorage()?.getItem(SIGN_OUT_KEY) !== epoch
    ) {
      throw new Error("You signed out while linking was in progress. Sign in again.");
    }
  };
}

export async function requestOpenClawIdLinkCode(
  client: GatewayBrowserClient,
  signedIn: OpenClawIdSignedIn,
): Promise<string> {
  const assertCurrent = guardOpenClawIdAccount(signedIn);
  assertCurrent();
  const result = await client.request<{ code: string }>("openclawId.authority", {
    action: "account_link_code",
    idToken: signedIn.idToken,
  });
  assertCurrent();
  return result.code;
}
