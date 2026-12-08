import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SecretsStoreMutationResult } from "../../../../packages/gateway-protocol/src/index.ts";
import type { SecretRef } from "../../../../src/config/types.secrets.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { registerSecretsStoreEnglish } from "../../i18n/locales/en-secrets-store.ts";

registerSecretsStoreEnglish();

export type StoreCredentialRef = SecretRef & { source: "store" };
export type NewStoredCredential = { saveAs: StoreCredentialRef; value: string };
/** Local form intent. NewStoredCredential must never be sent as config or a credential. */
export type CredentialDraft = string | SecretRef | NewStoredCredential;

export function isNewStoredCredential(value: unknown): value is NewStoredCredential {
  return (
    isRecord(value) &&
    typeof value.value === "string" &&
    isRecord(value.saveAs) &&
    value.saveAs.source === "store" &&
    typeof value.saveAs.provider === "string" &&
    typeof value.saveAs.id === "string"
  );
}

export function credentialDraftHasValue(value: CredentialDraft): boolean {
  return typeof value === "string"
    ? Boolean(value.trim())
    : isNewStoredCredential(value)
      ? Boolean(value.value.trim() && value.saveAs.id.trim())
      : Boolean(value.id);
}

/** Called only by the form's existing Save/Connect owner, on its captured Gateway. */
export async function prepareCredentialDraft(
  client: Pick<GatewayBrowserClient, "request">,
  draft: CredentialDraft,
  saved: (reference: StoreCredentialRef) => void,
): Promise<string | SecretRef> {
  if (!isNewStoredCredential(draft)) {
    return typeof draft === "string" ? draft.trim() : draft;
  }
  await client.request<SecretsStoreMutationResult>("secrets.store.set", {
    name: draft.saveAs.id,
    value: draft.value,
    kind: "secret",
    ifAbsent: true,
  });
  // A failed connection retains this reference, not a second write or the typed value.
  saved(draft.saveAs);
  return draft.saveAs;
}
