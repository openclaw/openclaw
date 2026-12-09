import {
  GATEWAY_HTTP_AUTHORIZATION_HEADER,
  GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_HEADER,
  GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_VALUE,
  GATEWAY_HTTP_AUTHORIZATION_REJECTED_HEADER,
  GATEWAY_HTTP_AUTHORIZATION_REJECTED_VALUE,
} from "../../../src/gateway/http-authorization-contract.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { t } from "../i18n/index.ts";
import { registerConnectionRecoveryEnglish } from "../i18n/locales/en-connection-recovery.ts";

registerConnectionRecoveryEnglish();

type HttpAuthorization = {
  root: URL;
  readCapability: () => boolean | null | undefined;
};
let httpAuthorization: HttpAuthorization | undefined;

/** The authenticated connection owns transport selection; unknown permits safe read recovery. */
export function bindBrowserHttpAuthorization(
  root: URL,
  readCapability: () => boolean | null | undefined,
): () => void {
  const owner: HttpAuthorization = { root, readCapability };
  httpAuthorization = owner;
  return () => {
    if (httpAuthorization === owner) {
      httpAuthorization = undefined;
    }
  };
}

function dedicatedAuthorization(init: RequestInit): RequestInit {
  const headers = new Headers(init.headers);
  const credential = headers.get("Authorization");
  if (credential?.toLowerCase().startsWith("bearer ")) {
    headers.delete("Authorization");
    headers.set(GATEWAY_HTTP_AUTHORIZATION_HEADER, credential);
  }
  // Fetch strips Authorization across origins, but preserves custom headers.
  // A proxy sign-in redirect must not carry the Gateway credential with it.
  return { ...init, headers, redirect: "error" };
}

export function acceptedGatewayHttpAuthorization(response: Response): boolean {
  return (
    response.headers.get(GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_HEADER) ===
    GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_VALUE
  );
}

function requiresBasicAuthorization(response: Response): boolean {
  return (
    response.status === 401 &&
    /(?:^|,)\s*Basic(?:\s|$)/i.test(response.headers.get("www-authenticate") ?? "")
  );
}

/** Only this response can establish that a mutation was refused before dispatch. */
export function rejectedGatewayHttpAuthorization(response: Response): boolean {
  return (
    response.status === 401 &&
    !acceptedGatewayHttpAuthorization(response) &&
    response.headers.get(GATEWAY_HTTP_AUTHORIZATION_REJECTED_HEADER) ===
      GATEWAY_HTTP_AUTHORIZATION_REJECTED_VALUE
  );
}

async function fetchWithGatewayHttpAuthorization(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const owner = httpAuthorization;
  const target = owner && URL.parse(url, owner.root);
  const credential = new Headers(init.headers).get("Authorization");
  if (
    !owner ||
    target?.origin !== owner.root.origin ||
    !credential?.toLowerCase().startsWith("bearer ")
  ) {
    return fetch(url, init);
  }
  const capability = owner.readCapability();
  if (capability === undefined) {
    return fetch(url, init);
  }
  const readOnly = !init.method || /^(GET|HEAD)$/i.test(init.method);
  // A read before hello may try the separate header safely. This avoids a
  // Safari Basic-login loop while the connection's capability is still unknown.
  const dedicated = capability === true || (readOnly && capability === null);
  init.signal?.throwIfAborted();
  const response = await fetch(url, dedicated ? dedicatedAuthorization(init) : init);
  if (response.status !== 401 || acceptedGatewayHttpAuthorization(response)) {
    return response;
  }
  if (dedicated && readOnly && capability === null) {
    init.signal?.throwIfAborted();
    if (httpAuthorization !== owner) {
      return response;
    }
    // This is the actual resource read, never a qualification request or cache.
    const alternate = await fetch(url, init);
    void response.body?.cancel().catch(() => undefined);
    return alternate;
  }
  if (dedicated && !rejectedGatewayHttpAuthorization(response)) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(t("connection.browserSignIn.gatewayAuthorizationRejected"));
  }
  if (!dedicated && requiresBasicAuthorization(response)) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(t("connection.browserSignIn.gatewayAuthorizationUnavailable"));
  }
  return response;
}

// `null` is a refused Gateway reconnect rather than one failed resource.
let browserAuth:
  | {
      reportFailure: (url: string | null) => void;
      pendingCheck?: () => Promise<void> | undefined;
    }
  | undefined;
const restoredListeners = createChangeListeners({ snapshot: true });

export function bindBrowserHttpFailures(
  reportFailure: (url: string | null) => void,
  pendingCheck?: () => Promise<void> | undefined,
): () => void {
  browserAuth = { reportFailure, pendingCheck };
  return () => {
    browserAuth = undefined;
  };
}

/** The active classification only; reading this never starts an HTTP request. */
export function getPendingBrowserAuthCheck(): Promise<void> | undefined {
  return browserAuth?.pendingCheck?.();
}

export function reportBrowserAccessDenied(url: string | null = null): void {
  browserAuth?.reportFailure(url);
}

export function subscribeBrowserAuthRestored(listener: () => void): () => void {
  const stop = restoredListeners.subscribe(listener);
  return () => {
    stop();
  };
}

export function notifyBrowserAuthRestored(): void {
  // A retry can replace its resource subscription during notification.
  restoredListeners.publish();
}

/** Preserve each caller's response, cancellation, and retry policy. */
export async function fetchControlUiResource(
  url: string,
  init?: RequestInit,
  reportAuthFailure = true,
): Promise<Response> {
  const reportFailure = () => {
    if (!init?.signal?.aborted) {
      browserAuth?.reportFailure(url);
    }
  };
  try {
    const response = await fetchWithGatewayHttpAuthorization(url, init);
    // The credential-recovery owner reports only its final rejected response.
    if (response.status === 401 && reportAuthFailure) {
      reportFailure();
    }
    return response;
  } catch (error) {
    reportFailure();
    throw error;
  }
}
