import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { randomToken } from "../commands/random-token.js";
import type { SecretRef } from "../config/types.secrets.js";
import { resolveDefaultSecretProviderAlias } from "../secrets/ref-contract.js";
import {
  assertSecretStoreValue,
  readSecretStoreValue,
  writeSecretStoreEntry,
} from "../secrets/store/secret-store.js";

const GATEWAY_AUTH_TOKEN_STORE_NAME = "OPENCLAW_GATEWAY_TOKEN";

const GATEWAY_AUTH_TOKEN_STORE_SCOPE = { kind: "team" } as const;

async function readStoredGatewayToken(): Promise<string | undefined> {
  const existing = await readSecretStoreValue({
    scope: GATEWAY_AUTH_TOKEN_STORE_SCOPE,
    name: GATEWAY_AUTH_TOKEN_STORE_NAME,
  });
  return existing.ok ? normalizeOptionalString(existing.value) : undefined;
}

export async function provisionGatewayTokenStoreRef(params: {
  config: Parameters<typeof resolveDefaultSecretProviderAlias>[0];
  token?: string;
}): Promise<{ ref: SecretRef; token: string }> {
  const stored = params.token ? undefined : await readStoredGatewayToken();
  const token = params.token ?? stored ?? randomToken();
  assertSecretStoreValue(token, "secret", GATEWAY_AUTH_TOKEN_STORE_NAME);
  if (token !== stored) {
    await writeSecretStoreEntry({
      scope: GATEWAY_AUTH_TOKEN_STORE_SCOPE,
      name: GATEWAY_AUTH_TOKEN_STORE_NAME,
      value: token,
      kind: "secret",
      updatedBy: "setup",
    });
  }
  return {
    ref: {
      source: "store",
      provider: resolveDefaultSecretProviderAlias(params.config, "store", {
        preferFirstProviderForSource: true,
      }),
      id: GATEWAY_AUTH_TOKEN_STORE_NAME,
    },
    token,
  };
}
