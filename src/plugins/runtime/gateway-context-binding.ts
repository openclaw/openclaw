import type {
  GatewayContextResolver,
  GatewayRequestContext,
} from "../../gateway/server-methods/types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

// The SDK host and execution frame survive module reloads; their bindings must share that identity.
const { bindings, lifetimes } = resolveGlobalSingleton(
  Symbol.for("openclaw.gatewayContextBindings"),
  () => ({
    bindings: new WeakMap<object, GatewayContextResolver>(),
    lifetimes: new WeakMap<GatewayContextResolver, AbortController>(),
  }),
);

export function getGatewayContextLifetime(resolver: GatewayContextResolver): AbortController {
  const existing = lifetimes.get(resolver);
  if (existing) {
    return existing;
  }
  // A closed resolver keeps its terminal lifetime even if a late loader borrows it again.
  const controller = new AbortController();
  lifetimes.set(resolver, controller);
  return controller;
}

export function bindGatewayContextResolver(
  owner: object,
  resolver: GatewayContextResolver | undefined,
): void {
  if (resolver) {
    bindings.set(owner, resolver);
  }
}

export function getGatewayContextResolver(owner: object): GatewayContextResolver | undefined {
  return bindings.get(owner);
}

export function getCanonicalGatewayContextResolver(
  resolver: GatewayContextResolver,
): GatewayContextResolver | undefined {
  const seen = new Set<GatewayContextResolver>();
  let current = resolver;
  while (!seen.has(current)) {
    seen.add(current);
    const parent = getGatewayContextResolver(current);
    if (!parent) {
      return current;
    }
    current = parent;
  }
  return undefined;
}

export function hasGatewayContextOwner(
  owner: object,
  gatewayOwner: GatewayContextResolver,
): boolean {
  const resolver = getGatewayContextResolver(owner);
  return resolver !== undefined && getCanonicalGatewayContextResolver(resolver) === gatewayOwner;
}

export function clearGatewayContextResolver(owner: object): boolean {
  return bindings.delete(owner);
}

export function getSharedGatewayContextResolver(
  owners: readonly object[],
): GatewayContextResolver | undefined {
  const resolvers = owners.map(getGatewayContextResolver);
  if (resolvers.every((resolve) => !resolve)) {
    return undefined;
  }
  const shared = () => {
    const contexts = resolvers.map((resolve) => {
      try {
        return resolve?.();
      } catch {
        return undefined;
      }
    });
    if (resolvers.some((resolve) => !resolve)) {
      throw new Error("incompatible Gateway bindings: bound and unbound owners");
    }
    if (contexts.some((context) => !context)) {
      return undefined;
    }
    if (contexts.some((context) => context !== contexts[0])) {
      throw new Error("incompatible Gateway instances");
    }
    return contexts[0];
  };
  const canonical = resolvers.map((resolve) =>
    resolve ? getCanonicalGatewayContextResolver(resolve) : undefined,
  );
  const owner = canonical[0];
  if (owner && canonical.every((candidate) => candidate === owner)) {
    bindGatewayContextResolver(shared, owner);
  }
  return shared;
}

export function captureGatewayContextResolver(
  resolveGatewayContext: GatewayContextResolver | undefined,
): GatewayContextResolver | undefined {
  if (!resolveGatewayContext) {
    return undefined;
  }
  let admittedContext: GatewayRequestContext | undefined;
  try {
    admittedContext = resolveGatewayContext();
  } catch {
    return () => undefined;
  }
  if (!admittedContext) {
    return () => undefined;
  }
  const resolveAdmittedContext = () => {
    try {
      return resolveGatewayContext() === admittedContext ? admittedContext : undefined;
    } catch {
      return undefined;
    }
  };
  bindGatewayContextResolver(resolveAdmittedContext, admittedContext.resolveGatewayContext);
  return resolveAdmittedContext;
}
