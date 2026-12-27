import type { ApplicationContext } from "./context-types.ts";
import { gatewayPresentationScope } from "./gateway-presentation-scope.ts";
import type { ApplicationGateway, ApplicationGatewaySnapshot } from "./gateway.ts";

type Hello = NonNullable<ApplicationGatewaySnapshot["hello"]>;

const reconnects = new WeakMap<object, Set<() => void>>();

function sameAccess(previous: Hello, next: Hello): boolean {
  const access = ({ auth, features, server }: Hello) =>
    JSON.stringify([auth?.role, auth?.scopes, features, server?.version, server?.buildId]);
  return access(previous) === access(next);
}

export function subscribeGatewayReconnect(
  gateway: object,
  listener: () => void,
): () => void {
  const listeners = reconnects.get(gateway);
  listeners?.add(listener);
  return () => listeners?.delete(listener);
}

export function createPageGateway(source: ApplicationGateway): ApplicationGateway {
  const listeners = new Set<(snapshot: ApplicationGatewaySnapshot) => void>();
  const reconnectListeners = new Set<() => void>();
  let snapshot = source.snapshot;
  let key = gatewayPresentationScope(source).key;
  let interrupted = false;
  source.subscribe((next) => {
    const nextKey = gatewayPresentationScope(source).key;
    const samePerson = nextKey === key && next.client === snapshot.client;
    key = nextKey;
    const held = snapshot.phase === "connected" && samePerson && snapshot.hello;
    if (held && next.hello && next.phase === "reconnecting" && !next.accessLost) {
      interrupted = true;
      return;
    }
    const reconnected = interrupted && next.phase === "connected";
    interrupted = false;
    if (reconnected && held && next.hello && sameAccess(held, next.hello)) {
      Object.assign(held, next.hello, { auth: held.auth, features: held.features });
      snapshot = { ...next, hello: held, selfUser: next.selfUser ?? snapshot.selfUser };
      listeners.forEach((listener) => listener(snapshot));
      reconnectListeners.forEach((listener) => listener());
      return;
    }
    snapshot =
      held && next.hello && next.phase === "connected" && sameAccess(held, next.hello)
        ? { ...next, hello: held, selfUser: next.selfUser ?? snapshot.selfUser }
        : next;
    listeners.forEach((listener) => listener(snapshot));
  });
  const gateway: ApplicationGateway = Object.create(source, {
    snapshot: { get: () => snapshot },
    subscribe: {
      value: (listener: (next: ApplicationGatewaySnapshot) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  reconnects.set(gateway, reconnectListeners);
  return gateway;
}

export function createPageContext(
  context: ApplicationContext,
  gateway: ApplicationGateway,
): ApplicationContext {
  return Object.create(context, { gateway: { value: gateway, enumerable: true } });
}
