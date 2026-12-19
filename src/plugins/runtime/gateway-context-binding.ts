import { isProxy } from "node:util/types";
import type {
  GatewayContextResolver,
  GatewayRequestContext,
} from "../../gateway/server-methods/types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  getGatewayContextBindingSlot,
  prepareGatewayContextBindingOwner,
} from "./gateway-context-binding-owner.js";

const {
  gatewayContextBindingKey,
  gatewayContextLifetimeKey,
  GatewayContextBinding,
  GatewayContextLifetime,
  canonicalResolverCache,
} = resolveGlobalSingleton(Symbol.for("openclaw.gatewayContextBindings"), () => {
  const canonicalResolverCache = {
    entries: new WeakMap<object, GatewayContextResolver | null>(),
  };
  class Binding {
    readonly #owner: object;
    #resolver: GatewayContextResolver | undefined;

    constructor(owner: object) {
      this.#owner = owner;
      Object.setPrototypeOf(this, null);
    }

    static read(value: unknown, owner: object): Binding | undefined {
      return typeof value === "object" &&
        value !== null &&
        #owner in value &&
        value.#owner === owner
        ? value
        : undefined;
    }

    static get(binding: Binding): GatewayContextResolver | undefined {
      return binding.#resolver;
    }

    static set(binding: Binding, resolver: GatewayContextResolver | undefined): void {
      if (
        typeof binding.#owner === "function" &&
        binding.#resolver !== resolver &&
        canonicalResolverCache.entries.has(binding.#owner)
      ) {
        canonicalResolverCache.entries = new WeakMap();
      }
      binding.#resolver = resolver;
    }
  }

  class Lifetime {
    readonly #owner: GatewayContextResolver;
    readonly #controller = new AbortController();

    constructor(owner: GatewayContextResolver) {
      this.#owner = owner;
      Object.setPrototypeOf(this, null);
    }

    static read(value: unknown, owner: GatewayContextResolver): AbortController | undefined {
      return typeof value === "object" &&
        value !== null &&
        #owner in value &&
        value.#owner === owner
        ? value.#controller
        : undefined;
    }
  }
  return {
    gatewayContextBindingKey: Symbol("gatewayContextBinding"),
    gatewayContextLifetimeKey: Symbol("gatewayContextLifetime"),
    GatewayContextBinding: Binding,
    GatewayContextLifetime: Lifetime,
    canonicalResolverCache,
  };
});
type GatewayContextBinding = InstanceType<typeof GatewayContextBinding>;

function getGatewayContextBinding(owner: object): GatewayContextBinding | undefined {
  const slot = getGatewayContextBindingSlot(owner);
  const binding: unknown =
    slot && Object.getOwnPropertyDescriptor(slot, gatewayContextBindingKey)?.value;
  return GatewayContextBinding.read(binding, owner);
}

export function getGatewayContextLifetime(resolver: GatewayContextResolver): AbortController {
  const retained: unknown = Object.getOwnPropertyDescriptor(
    resolver,
    gatewayContextLifetimeKey,
  )?.value;
  const existing = GatewayContextLifetime.read(retained, resolver);
  if (existing) {
    return existing;
  }
  const lifetime = new GatewayContextLifetime(resolver);
  Object.defineProperty(resolver, gatewayContextLifetimeKey, { value: lifetime });
  return GatewayContextLifetime.read(lifetime, resolver)!;
}

export function bindGatewayContextResolver(
  owner: object,
  resolver: GatewayContextResolver | undefined,
): void {
  if (resolver) {
    prepareGatewayContextBindingOwner(owner);
    let binding = getGatewayContextBinding(owner);
    if (!binding) {
      const slot = getGatewayContextBindingSlot(owner)!;
      binding = new GatewayContextBinding(owner);
      Object.defineProperty(slot, gatewayContextBindingKey, { value: binding });
    }
    GatewayContextBinding.set(binding, resolver);
  }
}

export function getGatewayContextResolver(owner: object): GatewayContextResolver | undefined {
  const binding = getGatewayContextBinding(owner);
  return binding ? GatewayContextBinding.get(binding) : undefined;
}

export function getCanonicalGatewayContextResolver(
  resolver: GatewayContextResolver,
): GatewayContextResolver | undefined {
  const cache = canonicalResolverCache?.entries;
  const cached = cache?.get(resolver);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const seen = new Set<GatewayContextResolver>();
  let cacheable = true;
  let current = resolver;
  let canonical: GatewayContextResolver | null = null;
  while (!seen.has(current)) {
    const cachedParent = cacheable ? cache?.get(current) : undefined;
    if (cachedParent !== undefined) {
      canonical = cachedParent;
      break;
    }
    seen.add(current);
    cacheable &&= !isProxy(current);
    const parent = getGatewayContextResolver(current);
    if (!parent) {
      canonical = current;
      break;
    }
    current = parent;
  }
  if (cache && cacheable) {
    for (const visited of seen) {
      cache.set(visited, canonical);
    }
  }
  return canonical ?? undefined;
}

export function hasGatewayContextOwner(
  owner: object,
  gatewayOwner: GatewayContextResolver,
): boolean {
  const resolver = getGatewayContextResolver(owner);
  return resolver !== undefined && getCanonicalGatewayContextResolver(resolver) === gatewayOwner;
}

export function clearGatewayContextResolver(owner: object): boolean {
  const binding = getGatewayContextBinding(owner);
  const bound = binding !== undefined && GatewayContextBinding.get(binding) !== undefined;
  if (binding) {
    GatewayContextBinding.set(binding, undefined);
  }
  return bound;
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
