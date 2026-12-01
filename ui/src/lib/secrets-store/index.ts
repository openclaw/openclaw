import type {
  SecretStoreEntry,
  SecretsStoreListResult,
  SecretsStoreMutationResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { ENV_SECRET_REF_ID_RE } from "../../../../src/config/types.secrets.js";
import { isSensitiveEnvName } from "../../../../src/secrets/secret-env-name.js";
import { parseSecretStoreDotEnvText } from "../../../../src/secrets/store/dotenv.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { registerSecretsStoreEnglish } from "../../i18n/locales/en-secrets-store.ts";
import { formatUiError } from "../format-error.ts";

registerSecretsStoreEnglish();

export type SecretsStoreDraft = {
  name: string;
  value: string;
  kind: "secret" | "env";
  allowedHosts: string;
};

export type SecretsStoreBulkEntry = Omit<SecretsStoreDraft, "allowedHosts">;

export type SecretsStoreBulkPreviewEntry = SecretsStoreBulkEntry & {
  existingKind?: "secret" | "env";
  preservedKind: boolean;
};

export type SecretsStoreState = {
  client: GatewayBrowserClient | null;
  connected: boolean;
  entries: SecretStoreEntry[];
  ownerId: string | null;
  loaded: boolean;
  loading: boolean;
  busy: boolean;
  error: string | null;
};

export function createInitialSecretsStoreState(
  snapshot: Partial<Pick<SecretsStoreState, "client" | "connected" | "ownerId">> = {},
): SecretsStoreState {
  return {
    client: snapshot.client ?? null,
    connected: snapshot.connected ?? false,
    entries: [],
    ownerId: snapshot.ownerId ?? null,
    loaded: false,
    loading: false,
    busy: false,
    error: null,
  };
}

export function hasSecretsStoreOwner(
  state: Pick<SecretsStoreState, "loaded" | "ownerId">,
): boolean {
  return state.loaded && typeof state.ownerId === "string" && state.ownerId.trim().length > 0;
}

export function parseAllowedHosts(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/u).filter(Boolean))];
}

async function refreshSnapshot(
  state: SecretsStoreState,
  client: GatewayBrowserClient,
): Promise<boolean> {
  const result = await client.request<SecretsStoreListResult>("secrets.store.list", {});
  if (state.client !== client || !state.connected) {
    return false;
  }
  state.entries = result.entries;
  const ownerId = result.ownerId?.trim();
  state.ownerId = ownerId ? ownerId : null;
  state.loaded = true;
  return true;
}

export async function loadSecretsStore(state: SecretsStoreState): Promise<boolean> {
  const client = state.client;
  if (!client || !state.connected || state.loading) {
    return false;
  }
  state.loading = true;
  state.error = null;
  try {
    return await refreshSnapshot(state, client);
  } catch (error) {
    if (state.client === client) {
      state.error = formatUiError(error);
    }
    return false;
  } finally {
    if (state.client === client) {
      state.loading = false;
    }
  }
}

type SingleStoreMutation = (client: GatewayBrowserClient) => Promise<SecretsStoreMutationResult>;

async function mutateAndReload(
  state: SecretsStoreState,
  mutation: SingleStoreMutation,
): Promise<SecretsStoreMutationResult | null> {
  const client = state.client;
  if (!client || !state.connected || state.busy) {
    return null;
  }
  state.busy = true;
  state.error = null;
  let result: SecretsStoreMutationResult | null = null;
  let mutationError: unknown;
  try {
    result = await mutation(client);
    state.loaded = false;
  } catch (error) {
    mutationError = error;
  }
  try {
    await refreshSnapshot(state, client);
  } catch (error) {
    mutationError ??= error;
  } finally {
    if (state.client === client) {
      state.busy = false;
      state.error = mutationError ? formatUiError(mutationError) : null;
    }
  }
  // A later inventory failure does not undo acknowledged writes.
  return result;
}

export function setSecretsStoreEntry(
  state: SecretsStoreState,
  draft: SecretsStoreDraft,
): Promise<SecretsStoreMutationResult | null> {
  return mutateAndReload(state, (client) =>
    client.request<SecretsStoreMutationResult>("secrets.store.set", {
      name: draft.name,
      value: draft.value,
      kind: draft.kind,
      ...(draft.kind === "secret"
        ? {
            allowedHosts: parseAllowedHosts(draft.allowedHosts),
          }
        : {}),
    }),
  );
}

export function updateSecretsStoreAllowedHosts(
  state: SecretsStoreState,
  name: string,
  allowedHosts: string,
): Promise<SecretsStoreMutationResult | null> {
  const expectedOwnerId = state.ownerId?.trim();
  if (!state.loaded || !expectedOwnerId) {
    return Promise.resolve(null);
  }
  return mutateAndReload(state, (client) =>
    client.request<SecretsStoreMutationResult>("secrets.store.allowedHosts", {
      expectedOwnerId,
      name,
      allowedHosts: parseAllowedHosts(allowedHosts),
    }),
  );
}

export function deleteSecretsStoreEntry(
  state: SecretsStoreState,
  name: string,
): Promise<SecretsStoreMutationResult | null> {
  return mutateAndReload(state, (client) =>
    client.request<SecretsStoreMutationResult>("secrets.store.delete", { name }),
  );
}

export function parseSecretsStoreBulkInput(
  raw: string,
  autoDetectSecrets: boolean,
  existingEntries: readonly Pick<SecretStoreEntry, "name" | "kind">[] = [],
): { entries: SecretsStoreBulkPreviewEntry[]; invalidNames: string[] } {
  const parsed = parseSecretStoreDotEnvText(raw);
  const existingKinds = new Map(existingEntries.map((entry) => [entry.name, entry.kind] as const));
  const invalidNames = Object.keys(parsed).filter((name) => !ENV_SECRET_REF_ID_RE.test(name));
  const entries: SecretsStoreBulkPreviewEntry[] = Object.entries(parsed).map(([name, value]) => {
    const existingKind = existingKinds.get(name);
    const detectedKind = autoDetectSecrets && isSensitiveEnvName(name) ? "secret" : "env";
    const kind = existingKind ?? detectedKind;
    const entry: SecretsStoreBulkPreviewEntry = {
      name,
      value,
      kind,
      preservedKind: existingKind !== undefined && existingKind !== detectedKind,
    };
    if (existingKind) {
      entry.existingKind = existingKind;
    }
    return entry;
  });
  return { entries, invalidNames };
}

export async function bulkSetSecretsStoreEntries(
  state: SecretsStoreState,
  entries: readonly SecretsStoreBulkEntry[],
): Promise<{ saved: number; warningCount: number } | null> {
  const expectedOwnerId = state.ownerId?.trim();
  if (entries.length === 0 || !state.loaded || !expectedOwnerId) {
    return null;
  }
  const reply = await mutateAndReload(state, (client) =>
    client.request<SecretsStoreMutationResult>("secrets.store.import", {
      expectedOwnerId,
      inheritExistingKind: true,
      entries: entries.map(({ name, value, kind }) => ({ name, value, kind })),
    }),
  );
  return reply ? { saved: entries.length, warningCount: reply.warningCount ?? 0 } : null;
}
