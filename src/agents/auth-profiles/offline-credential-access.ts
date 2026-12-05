import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { AuthProfileCredential } from "./types.js";

type PrepareSelectedProfile = (
  profileId: string,
  profile: AuthProfileCredential,
) => Promise<AuthProfileCredential | undefined>;

type OfflineAccountScope = { agentDir: string; provider: string; prepare?: PrepareSelectedProfile };
// The CLI compiler and provider auth can enter through different SDK chunks.
const scopes = resolveGlobalSingleton(
  Symbol.for("openclaw.offlineAccountPreparation"),
  () => new AsyncLocalStorage<OfflineAccountScope>(),
);

/** Only the currently compiling offline adapter can prepare its selected agent's credential. */
export async function withOfflineAccountPreparation<T>(
  agentDir: string,
  provider: string,
  prepare: PrepareSelectedProfile,
  run: () => Promise<T>,
): Promise<T> {
  const scope: OfflineAccountScope = { agentDir, provider: normalizeProviderId(provider), prepare };
  try {
    return await scopes.run(scope, run);
  } finally {
    scope.prepare = undefined;
  }
}

export function getOfflineAccountPreparation(
  agentDir?: string,
  provider?: string,
): PrepareSelectedProfile | undefined {
  const scope = scopes.getStore();
  if (
    !scope ||
    scope.agentDir !== agentDir ||
    !provider ||
    scope.provider !== normalizeProviderId(provider)
  ) {
    return undefined;
  }
  return scope.prepare;
}
