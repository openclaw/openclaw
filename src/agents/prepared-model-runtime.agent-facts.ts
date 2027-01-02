import type { ConfiguredModelRef } from "@openclaw/model-catalog-core/configured-model-refs";
import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { nativePluginBindings } from "../plugins/loader-runtime-load.js";
import type { AgentCredentialMap } from "./agent-auth-credentials.js";
import { discoverAuthStorageFacts } from "./agent-model-discovery.js";
import type { PreparedModelRuntimeAgentBaseFacts } from "./prepared-model-runtime.catalog-contract.js";
import { collectPreparedModelRuntimeProviderIds } from "./prepared-model-runtime.configured.js";
import type { PreparedModelRuntimeInput } from "./prepared-model-runtime.types.js";

export async function prepareAgentFacts(
  input: PreparedModelRuntimeInput,
  ambientCredentials: Readonly<AgentCredentialMap>,
  configuredScope: {
    configuredModelRefs: readonly ConfiguredModelRef[];
    providerIds: readonly string[];
  },
  assertCurrent: () => void,
  includeCredentialProviders: boolean,
): Promise<PreparedModelRuntimeAgentBaseFacts> {
  const env = input.env ?? process.env;
  const preparedStore = await nativePluginBindings.authStore.prepareAuthProfileStoreForModelRuntime(
    input.agentDir,
    {
      config: input.config,
      inheritedAuthDir: input.inheritedAuthDir,
      skipCredentials: input.skipCredentials,
    },
    assertCurrent,
    env,
  );
  assertCurrent();
  const authFacts = await discoverAuthStorageFacts(input.agentDir, {
    config: input.config,
    readOnly: true,
    ambientCredentials,
    ...(preparedStore ? { preparedStore } : {}),
    ...(input.skipCredentials ? { skipCredentials: true } : {}),
    ...(input.inheritedAuthDir ? { inheritedAuthDir: input.inheritedAuthDir } : {}),
    ...(input.workspaceDir ? { workspaceDir: input.workspaceDir } : {}),
    ...(input.env ? { env } : {}),
  });
  return {
    input,
    env,
    authStore: authFacts.store,
    templateAuthStorage: authFacts.authStorage,
    credentials: authFacts.credentials,
    selectedProfileIds: authFacts.selectedProfileIds,
    configuredModelRefs: configuredScope.configuredModelRefs.flatMap(({ value }) => {
      const ref = parseModelCatalogRef(value);
      return ref ? [ref] : [];
    }),
    providerIds: [
      ...new Set([
        ...configuredScope.providerIds,
        ...(includeCredentialProviders
          ? collectPreparedModelRuntimeProviderIds(input.config, authFacts.credentials, true, [])
          : []),
      ]),
    ].toSorted((left, right) => left.localeCompare(right)),
  };
}
