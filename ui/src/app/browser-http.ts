import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import {
  GATEWAY_HTTP_AUTHORIZATION_HEADER,
  GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_HEADER,
  GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_VALUE,
} from "../../../src/gateway/http-authorization-contract.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { t } from "../i18n/index.ts";
import { registerConnectionRecoveryEnglish } from "../i18n/locales/en-connection-recovery.ts";

registerConnectionRecoveryEnglish();

type HttpAuthorization = {
  root: URL;
  readCredentials: () => readonly string[];
};
let httpAuthorization: HttpAuthorization | undefined;

/** The document's recovery lifetime owns HTTP transport selection for its Gateway. */
export function bindBrowserHttpAuthorization(
  root: URL,
  readCredentials: () => readonly string[],
): () => void {
  const owner: HttpAuthorization = { root, readCredentials };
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
  return { ...init, headers };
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
  const credentials = owner.readCredentials();
  const current = () => {
    const latest = owner.readCredentials();
    return (
      httpAuthorization === owner &&
      credentials.length === latest.length &&
      credentials.every((value, index) => value === latest[index])
    );
  };
  const readOnly = !init.method || /^(GET|HEAD)$/i.test(init.method);
  let dedicated = false;
  let credentialRejected = false;
  if (!readOnly) {
    // Prefer the verified Gateway transport for every write method. A proxy may
    // allow HEAD while requiring Basic for PUT or POST. The legacy target probe
    // only determines whether an unavailable transport needs an explicit error.
    const deadline = AbortSignal.timeout(5_000);
    const probeSignal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const probe = async (probeUrl: string | URL, probeInit: RequestInit) => {
      try {
        probeSignal.throwIfAborted();
        return await fetch(probeUrl, {
          ...probeInit,
          method: "HEAD",
          cache: "no-store",
          redirect: "manual",
          signal: probeSignal,
        });
      } catch {
        init.signal?.throwIfAborted();
        // Some proxies reset or time out HEAD while ordinary writes work.
        // An inconclusive probe must not disable that existing transport.
        return undefined;
      }
    };
    const probeUrl = new URL(CONTROL_UI_BOOTSTRAP_CONFIG_PATH.slice(1), owner.root);
    for (const token of credentials) {
      const response = await probe(probeUrl, {
        credentials: "same-origin",
        headers: { [GATEWAY_HTTP_AUTHORIZATION_HEADER]: `Bearer ${token}` },
      });
      if (response?.ok && acceptedGatewayHttpAuthorization(response)) {
        dedicated = true;
        break;
      }
      if (
        token === credential.slice(7) &&
        response?.status === 401 &&
        !requiresBasicAuthorization(response)
      ) {
        // Preserve the existing credential owner's 401 fallback when this
        // credential was already rejected by the safe Gateway probe.
        credentialRejected = true;
      }
    }
    if (!dedicated) {
      const frontDoor = await probe(url, {
        headers: init.headers,
        credentials: init.credentials ?? "same-origin",
      });
      if (frontDoor && requiresBasicAuthorization(frontDoor)) {
        throw new Error(t("connection.browserSignIn.gatewayAuthorizationUnavailable"));
      }
    }
  }
  init.signal?.throwIfAborted();
  if (!current()) {
    throw new DOMException("Gateway request is no longer current", "AbortError");
  }
  const response = await fetch(url, dedicated ? dedicatedAuthorization(init) : init);
  if (
    dedicated &&
    !credentialRejected &&
    response.status === 401 &&
    !acceptedGatewayHttpAuthorization(response)
  ) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(t("connection.browserSignIn.gatewayAuthorizationRejected"));
  }
  if (!readOnly || !requiresBasicAuthorization(response)) {
    return response;
  }
  init.signal?.throwIfAborted();
  if (!current()) {
    return response;
  }
  const alternate = await fetch(url, dedicatedAuthorization(init));
  void response.body?.cancel().catch(() => undefined);
  return alternate;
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

export function reportBrowserAccessDenied(): void {
  browserAuth?.reportFailure(null);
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
export async function fetchControlUiResource(url: string, init?: RequestInit): Promise<Response> {
  const reportFailure = () => {
    if (!init?.signal?.aborted) {
      browserAuth?.reportFailure(url);
    }
  };
  try {
    const response = await fetchWithGatewayHttpAuthorization(url, init);
    if (response.status === 401) {
      reportFailure();
    }
    return response;
  } catch (error) {
    reportFailure();
    throw error;
  }
}
