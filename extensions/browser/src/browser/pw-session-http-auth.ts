import type { Browser, BrowserContext } from "playwright-core";

export type FenceHttpCredentials = {
  username: string;
  password: string;
};

type AuthChallenge = {
  source?: string;
  origin?: string;
};

type AuthRequiredEvent = {
  requestId: string;
  frameId?: string;
  authChallenge?: AuthChallenge;
};

type AuthChallengeResponse =
  | { response: "Default" }
  | { response: "CancelAuth" }
  | { response: "ProvideCredentials"; username: string; password: string };

type AuthTarget = {
  events: {
    on: (event: "Fetch.authRequired", listener: (event: AuthRequiredEvent) => void) => unknown;
    off: (event: "Fetch.authRequired", listener: (event: AuthRequiredEvent) => void) => unknown;
  };
  send: (
    method: "Fetch.continueWithAuth",
    params: {
      requestId: string;
      authChallengeResponse: AuthChallengeResponse;
    },
  ) => Promise<unknown>;
};

const MAX_ANSWERED_CHALLENGES = 256;
const relayBrowsers = new WeakSet<Browser>();
const scopeByBrowser = new WeakMap<Browser, object>();
const credentialsByScope = new WeakMap<object, FenceHttpCredentials>();
const listenersByScope = new WeakMap<object, Set<() => Promise<unknown>>>();
const updateTailByScope = new WeakMap<object, Promise<void>>();

function resolveAuthScope(context: BrowserContext): object {
  const browser = context.browser?.() ?? null;
  return (browser && scopeByBrowser.get(browser)) ?? context;
}

export function markRelayBrowser(browser: Browser, scope?: object): void {
  relayBrowsers.add(browser);
  if (scope) {
    scopeByBrowser.set(browser, scope);
  }
}

export function usesExtensionRelay(context: BrowserContext): boolean {
  const browser = context.browser?.() ?? null;
  return browser !== null && relayBrowsers.has(browser);
}

export function getFenceHttpCredentials(context: BrowserContext): FenceHttpCredentials | undefined {
  const credentials = credentialsByScope.get(resolveAuthScope(context));
  return credentials ? { ...credentials } : undefined;
}

export function hasFenceHttpCredentials(context: BrowserContext): boolean {
  return credentialsByScope.has(resolveAuthScope(context));
}

export function interception(context: BrowserContext): { handleAuthRequests?: true } {
  return hasFenceHttpCredentials(context) ? { handleAuthRequests: true } : {};
}

export function onChange(context: BrowserContext, sync: () => Promise<unknown>): () => void {
  const scope = resolveAuthScope(context);
  let listeners = listenersByScope.get(scope);
  if (!listeners) {
    listeners = new Set();
    listenersByScope.set(scope, listeners);
  }
  listeners.add(sync);
  return () => {
    const current = listenersByScope.get(scope);
    if (!current) {
      return;
    }
    current.delete(sync);
    if (current.size === 0) {
      listenersByScope.delete(scope);
    }
  };
}

export async function setFenceHttpCredentials(
  context: BrowserContext,
  credentials: FenceHttpCredentials | null,
): Promise<void> {
  const scope = resolveAuthScope(context);
  const previous = updateTailByScope.get(scope) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(async () => {
      const prior = credentialsByScope.get(scope);
      if (credentials) {
        credentialsByScope.set(scope, { ...credentials });
      } else {
        credentialsByScope.delete(scope);
      }
      const results = await Promise.allSettled(
        [...(listenersByScope.get(scope) ?? [])].map((listener) =>
          Promise.resolve().then(() => listener()),
        ),
      );
      const errors = results
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) =>
          result.reason instanceof Error ? result.reason : new Error(String(result.reason)),
        );
      const [firstError] = errors;
      if (firstError) {
        if (credentials !== null) {
          if (prior) {
            credentialsByScope.set(scope, prior);
          } else {
            credentialsByScope.delete(scope);
          }
          await Promise.allSettled(
            [...(listenersByScope.get(scope) ?? [])].map((listener) =>
              Promise.resolve().then(() => listener()),
            ),
          );
        }
        throw errors.length === 1
          ? firstError
          : new AggregateError(errors, "Failed to update browser HTTP auth interception");
      }
    });
  const tail = run
    .then(
      () => {},
      () => {},
    )
    .finally(() => {
      if (updateTailByScope.get(scope) === tail) {
        updateTailByScope.delete(scope);
      }
    });
  updateTailByScope.set(scope, tail);
  await run;
}

export function answer(
  resolveContext: (frameId?: string) => BrowserContext | undefined,
  target: AuthTarget,
): () => void {
  const answered = new Set<string>();
  const listener = (event: AuthRequiredEvent) => {
    const context = resolveContext(event.frameId);
    const credentials = context ? credentialsByScope.get(resolveAuthScope(context)) : undefined;
    const isProxy = event.authChallenge?.source === "Proxy";
    let authChallengeResponse: AuthChallengeResponse;
    if (!credentials || isProxy) {
      authChallengeResponse = { response: "Default" };
    } else {
      const key = `${event.requestId}\0${event.authChallenge?.origin ?? ""}`;
      if (answered.has(key)) {
        authChallengeResponse = { response: "CancelAuth" };
      } else {
        answered.add(key);
        if (answered.size > MAX_ANSWERED_CHALLENGES) {
          const oldest = answered.values().next().value;
          if (oldest !== undefined) {
            answered.delete(oldest);
          }
        }
        authChallengeResponse = {
          response: "ProvideCredentials",
          username: credentials.username,
          password: credentials.password,
        };
      }
    }
    void target
      .send("Fetch.continueWithAuth", {
        requestId: event.requestId,
        authChallengeResponse,
      })
      .catch(() => {});
  };
  target.events.on("Fetch.authRequired", listener);
  return () => {
    target.events.off("Fetch.authRequired", listener);
  };
}
