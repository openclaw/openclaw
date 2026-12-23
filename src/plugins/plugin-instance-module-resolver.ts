import Module from "node:module";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { PluginGenerationArtifact } from "./plugin-generation-artifact.types.js";
import { pluginInstanceInvocation } from "./plugin-instance-invocation.js";
import type { PluginModuleLoaderOwner } from "./plugin-instance.types.js";

export const retainedNativeEsmOwners = resolveGlobalSingleton(
  Symbol.for("openclaw.retainedNativeEsmPluginOwners"),
  () =>
    new WeakMap<
      PluginModuleLoaderOwner,
      { owners: Set<PluginModuleLoaderOwner>; artifact?: PluginGenerationArtifact }
    >(),
);

type ModuleResolver = {
  instance: PluginModuleLoaderOwner;
  resolve: Module.ResolveHookSync;
};
const moduleResolvers = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginInstanceModuleResolvers"),
  (): {
    boundaries: Map<string, ModuleResolver[]>;
    hooks?: ReturnType<typeof Module.registerHooks>;
  } => ({ boundaries: new Map() }),
);

function findModuleResolver(url: string | undefined): Module.ResolveHookSync | undefined {
  if (!url?.startsWith("file:")) {
    return undefined;
  }
  for (let end = url.lastIndexOf("/"); end >= 7; end = url.lastIndexOf("/", end - 1)) {
    const owners = moduleResolvers.boundaries.get(url.slice(0, end + 1));
    if (owners) {
      const requested = pluginInstanceInvocation.getStore()?.instance;
      return (owners.find((owner) => owner.instance === requested) ?? owners.at(-1))?.resolve;
    }
  }
  return undefined;
}

const resolvePluginInstanceModule: Module.ResolveHookSync = (specifier, context, nextResolve) => {
  const requested = pluginInstanceInvocation.getStore()?.instance;
  const retained = requested && retainedNativeEsmOwners.get(requested);
  if (requested && retained && !retained.owners.has(requested)) {
    throw new Error("Plugin native ESM capture has no live workspace owner for this load");
  }
  const parent = findModuleResolver(context.parentURL);
  if (parent) {
    return parent(specifier, context, nextResolve);
  }
  const resolved = nextResolve(specifier, context);
  const target = findModuleResolver(resolved.url);
  return target ? target(specifier, context, () => resolved) : resolved;
};

export function registerPluginInstanceModuleResolver(
  boundaryUrl: string,
  owner: ModuleResolver,
): () => void {
  let owners = moduleResolvers.boundaries.get(boundaryUrl);
  if (!owners) {
    owners = [];
    moduleResolvers.boundaries.set(boundaryUrl, owners);
  }
  owners.push(owner);
  moduleResolvers.hooks ??= Module.registerHooks({
    resolve: resolvePluginInstanceModule,
  });
  return () => {
    owners.splice(owners.indexOf(owner), 1);
    if (owners.length === 0) {
      moduleResolvers.boundaries.delete(boundaryUrl);
    }
    if (moduleResolvers.boundaries.size === 0) {
      moduleResolvers.hooks?.deregister();
      moduleResolvers.hooks = undefined;
    }
  };
}
