import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { authProfilesLog } from "./constants.js";
import { hasUsableOAuthCredential } from "./credential-state.js";
import { readExternalCliBootstrapCredential } from "./external-cli-sync.js";
import { isSafeToAdoptBootstrapOAuthIdentity } from "./oauth-shared.js";
import type { OAuthCredential } from "./types.js";

type OAuthBootstrapCredentialReader = (params: {
  profileId: string;
  credential: OAuthCredential;
}) => OAuthCredential | null;

/** Select local OAuth unless a safe external bootstrap credential should win. */
export function resolveEffectiveOAuthCredentialCore(params: {
  profileId: string;
  credential: OAuthCredential;
  now?: number;
  readBootstrapCredential: OAuthBootstrapCredentialReader;
}): OAuthCredential {
  if (isUserModelAuthProfileId(params.profileId)) {
    return params.credential;
  }
  const imported = params.readBootstrapCredential({
    profileId: params.profileId,
    credential: params.credential,
  });
  if (!imported) {
    return params.credential;
  }
  if (hasUsableOAuthCredential(params.credential, { now: params.now })) {
    return params.credential;
  }
  if (!isSafeToAdoptBootstrapOAuthIdentity(params.credential, imported)) {
    authProfilesLog.warn(
      "refused external oauth bootstrap credential: identity mismatch or missing binding",
      {
        profileId: params.profileId,
        provider: params.credential.provider,
      },
    );
    return params.credential;
  }
  if (hasUsableOAuthCredential(imported, { now: params.now })) {
    return imported;
  }
  return params.credential;
}

export function resolveEffectiveOAuthCredential(params: {
  profileId: string;
  credential: OAuthCredential;
  now?: number;
}): OAuthCredential {
  return resolveEffectiveOAuthCredentialCore({
    ...params,
    readBootstrapCredential: readExternalCliBootstrapCredential,
  });
}
