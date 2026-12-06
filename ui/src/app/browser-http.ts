import { racePromiseWithAbortSignal } from "@openclaw/retry";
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

type HttpQualification = { dedicated: boolean; rejected: Set<string> };
type HttpAuthorizationState = {
  connection: string | null;
  credentials: readonly string[];
  lifetime: AbortController;
  result?: HttpQualification;
  pending?: Promise<HttpQualification>;
};
type HttpAuthorization = {
  root: URL;
  readCredentials: () => readonly string[];
  readConnection: () => string | null;
  state?: HttpAuthorizationState;
};
/** One logical action keeps its probe budget across rejected-credential recovery. */
export type BrowserHttpAuthorizationAttempt = {
  state?: HttpAuthorizationState;
  qualification?: HttpQualification;
  freshlyQualified?: boolean;
  deadline?: AbortSignal;
  frontDoorChecked?: boolean;
};
let httpAuthorization: HttpAuthorization | undefined;

function retireHttpAuthorization(owner: HttpAuthorization | undefined): void {
  owner?.state?.lifetime.abort();
  if (owner) {
    owner.state = undefined;
  }
}

/** The document's recovery lifetime owns HTTP transport selection for its Gateway. */
export function bindBrowserHttpAuthorization(
  root: URL,
  readCredentials: () => readonly string[],
  readConnection: () => string | null = () => null,
): () => void {
  retireHttpAuthorization(httpAuthorization);
  const owner: HttpAuthorization = { root, readCredentials, readConnection };
  httpAuthorization = owner;
  return () => {
    retireHttpAuthorization(owner);
    if (httpAuthorization === owner) {
      httpAuthorization = undefined;
    }
  };
}

function currentHttpAuthorization(
  owner: HttpAuthorization,
  state: HttpAuthorizationState,
): boolean {
  const latest = owner.readCredentials();
  return (
    httpAuthorization === owner &&
    state.connection === owner.readConnection() &&
    state.credentials.length === latest.length &&
    state.credentials.every((value, index) => value === latest[index])
  );
}

function captureHttpAuthorization(owner: HttpAuthorization): HttpAuthorizationState {
  if (!owner.state || !currentHttpAuthorization(owner, owner.state)) {
    retireHttpAuthorization(owner);
    owner.state = {
      connection: owner.readConnection(),
      credentials: owner.readCredentials(),
      lifetime: new AbortController(),
    };
  }
  return owner.state;
}

async function probeHttpAuthorization(
  url: string | URL,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response | undefined> {
  try {
    signal.throwIfAborted();
    return await fetch(url, {
      ...init,
      method: "HEAD",
      cache: "no-store",
      redirect: "manual",
      signal,
    });
  } catch {
    // A failed HEAD says nothing about a working ordinary-Bearer route.
    return undefined;
  }
}

function qualifyHttpAuthorization(
  owner: HttpAuthorization,
  state: HttpAuthorizationState,
): Promise<HttpQualification> {
  if (state.result) {
    return Promise.resolve(state.result);
  }
  if (state.pending) {
    return state.pending;
  }
  const signal = AbortSignal.any([state.lifetime.signal, AbortSignal.timeout(5_000)]);
  const pending = (async () => {
    const result: HttpQualification = { dedicated: false, rejected: new Set() };
    const url = new URL(CONTROL_UI_BOOTSTRAP_CONFIG_PATH.slice(1), owner.root);
    for (const token of state.credentials) {
      if (signal.aborted) {
        break;
      }
      const response = await probeHttpAuthorization(
        url,
        {
          credentials: "same-origin",
          headers: { [GATEWAY_HTTP_AUTHORIZATION_HEADER]: `Bearer ${token}` },
        },
        signal,
      );
      if (response?.ok && acceptedGatewayHttpAuthorization(response)) {
        result.dedicated = true;
        if (owner.state === state) {
          state.result = result;
        }
        break;
      }
      if (response?.status === 401 && !requiresBasicAuthorization(response)) {
        result.rejected.add(token);
      }
    }
    return result;
  })();
  state.pending = pending;
  void pending.finally(() => {
    if (state.pending === pending) {
      state.pending = undefined;
    }
  });
  return pending;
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

async function fetchWithGatewayHttpAuthorization(
  url: string,
  init: RequestInit = {},
  attempt: BrowserHttpAuthorizationAttempt = {},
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
  const state = attempt.state ?? captureHttpAuthorization(owner);
  attempt.state = state;
  const current = () => currentHttpAuthorization(owner, state);
  const readOnly = !init.method || /^(GET|HEAD)$/i.test(init.method);
  const token = credential.slice(7);
  const probeSignal = () => {
    attempt.deadline ??= AbortSignal.timeout(5_000);
    return AbortSignal.any([
      attempt.deadline,
      state.lifetime.signal,
      ...(init.signal ? [init.signal] : []),
    ]);
  };
  let qualification = attempt.qualification;
  if (!readOnly && !qualification) {
    if (state.result) {
      qualification = state.result;
      attempt.frontDoorChecked = true;
    } else {
      attempt.freshlyQualified = true;
      const signal = probeSignal();
      try {
        qualification = await racePromiseWithAbortSignal(
          qualifyHttpAuthorization(owner, state),
          signal,
        );
      } catch {
        init.signal?.throwIfAborted();
        qualification = { dedicated: false, rejected: new Set() };
      }
    }
    attempt.qualification = qualification;
  }
  if (!readOnly && !qualification?.dedicated && !attempt.frontDoorChecked) {
    attempt.frontDoorChecked = true;
    const frontDoor = await probeHttpAuthorization(
      url,
      {
        headers: init.headers,
        credentials: init.credentials ?? "same-origin",
      },
      probeSignal(),
    );
    if (frontDoor && requiresBasicAuthorization(frontDoor)) {
      throw new Error(t("connection.browserSignIn.gatewayAuthorizationUnavailable"));
    }
  }
  init.signal?.throwIfAborted();
  if (!current()) {
    throw new DOMException("Gateway request is no longer current", "AbortError");
  }
  const dedicated = qualification?.dedicated === true;
  const response = await fetch(url, dedicated ? dedicatedAuthorization(init) : init);
  if (!readOnly && !dedicated && requiresBasicAuthorization(response)) {
    state.result = undefined;
    void response.body?.cancel().catch(() => undefined);
    throw new Error(t("connection.browserSignIn.gatewayAuthorizationUnavailable"));
  }
  if (
    qualification?.dedicated &&
    response.status === 401 &&
    !acceptedGatewayHttpAuthorization(response)
  ) {
    if (!qualification.rejected.has(token)) {
      state.result = undefined;
      // A formerly accepted credential may expire. A safe rejection of that
      // exact credential permits the existing fallback; a route-only failure
      // must remain visible and must never replay the mutation.
      const check = attempt.freshlyQualified
        ? undefined
        : await probeHttpAuthorization(
            new URL(CONTROL_UI_BOOTSTRAP_CONFIG_PATH.slice(1), owner.root),
            {
              credentials: "same-origin",
              headers: { [GATEWAY_HTTP_AUTHORIZATION_HEADER]: credential },
            },
            probeSignal(),
          );
      init.signal?.throwIfAborted();
      if (check?.status === 401 && !requiresBasicAuthorization(check)) {
        qualification.rejected.add(token);
      } else {
        void response.body?.cancel().catch(() => undefined);
        throw new Error(t("connection.browserSignIn.gatewayAuthorizationRejected"));
      }
    }
  } else if (!readOnly && owner.state === state) {
    if (acceptedGatewayHttpAuthorization(response)) {
      state.result = { dedicated: true, rejected: qualification?.rejected ?? new Set() };
    } else if (response.status === 401 || response.status === 403) {
      state.result = undefined;
    } else if (
      !dedicated &&
      response.status >= 200 &&
      response.status < 500 &&
      !state.result?.dedicated
    ) {
      // Retain the ordinary transport only after the real route answers. An
      // inconclusive HEAD alone never becomes a connection-wide negative fact.
      state.result = qualification;
    }
  }
  if (
    readOnly &&
    (response.status === 401 || response.status === 403) &&
    !acceptedGatewayHttpAuthorization(response)
  ) {
    state.result = undefined;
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
  if (acceptedGatewayHttpAuthorization(alternate) && owner.state === state) {
    if (!state.result?.dedicated) {
      state.result = { dedicated: true, rejected: new Set() };
    }
  }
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
  retireHttpAuthorization(httpAuthorization);
  // A retry can replace its resource subscription during notification.
  restoredListeners.publish();
}

/** Preserve each caller's response, cancellation, and retry policy. */
export async function fetchControlUiResource(
  url: string,
  init?: RequestInit,
  attempt?: BrowserHttpAuthorizationAttempt,
): Promise<Response> {
  const reportFailure = () => {
    if (!init?.signal?.aborted) {
      browserAuth?.reportFailure(url);
    }
  };
  try {
    const response = await fetchWithGatewayHttpAuthorization(url, init, attempt);
    // The credential-recovery owner reports only its final rejected response.
    if (response.status === 401 && !attempt) {
      reportFailure();
    }
    return response;
  } catch (error) {
    reportFailure();
    throw error;
  }
}
