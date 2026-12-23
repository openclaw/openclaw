import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { OpenClawConfig } from "./types.openclaw.js";

type Source = { profile: string; revision: string };
const routing = resolveGlobalSingleton(
  Symbol.for("openclaw.webFetchUpgradeRouting"),
  () => ({ sources: new WeakMap<object, Source>(), admittedRevisions: new Map<string, string>() }),
  (state) => state.admittedRevisions.clear(),
);

export function bindWebFetchConfigSource(
  target: object,
  stateDir: string,
  path: string,
  revision: string,
): void {
  routing.sources.set(target, { profile: JSON.stringify([stateDir, path]), revision });
}

export function copyWebFetchConfigSource(from: unknown, to: unknown): void {
  if (!to || typeof to !== "object") {
    return;
  }
  const source = from && typeof from === "object" ? routing.sources.get(from) : undefined;
  if (source) {
    routing.sources.set(to, source);
  } else {
    routing.sources.delete(to);
  }
}

export function admitWebFetchStartup(config: OpenClawConfig, noLegacyFallback: boolean): void {
  const source = routing.sources.get(config);
  if (!source) {
    return;
  }
  if (noLegacyFallback) {
    routing.admittedRevisions.set(source.profile, source.revision);
  } else {
    routing.admittedRevisions.delete(source.profile);
  }
}

export function requiresGatewayOnlyWebFetch(config?: OpenClawConfig): boolean {
  if (config?.meta?.migrations?.webFetchProvider || config?.tools?.web?.fetch?.provider?.trim()) {
    return false;
  }
  const source = config && routing.sources.get(config);
  return !source || routing.admittedRevisions.get(source.profile) !== source.revision;
}
