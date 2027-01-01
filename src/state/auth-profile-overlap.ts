import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readAuthProfileAuthorizationLifetimes } from "../agents/auth-profiles/authorization-lifetime.js";
import { inlineAuthProfileCredentialSchema } from "../agents/auth-profiles/credential-schema.js";
import {
  isFailedOAuthRefreshFence,
  isPendingOAuthRefreshFence,
  isSameOAuthRefreshGeneration,
} from "../agents/auth-profiles/oauth-refresh-marker.js";
import { parseAuthProfileCredential } from "../agents/auth-profiles/persisted-store.js";
import { inspectAuthProfileJsonCell } from "../agents/auth-profiles/sqlite-json.js";
import type { OAuthCredential } from "../agents/auth-profiles/types.js";
import {
  readSqliteCommitReceipt,
  type SqliteCommitReceipt,
} from "../infra/sqlite-commit-receipt.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "./openclaw-state-db-readonly.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";

type Grant = { lifetime?: string; original?: OAuthCredential; claim?: OAuthCredential };
function refreshImage(postimage: unknown, grants: Map<string, Grant>) {
  const storedJson = JSON.stringify(postimage);
  if (!storedJson) {
    return undefined;
  }
  const raw: unknown = JSON.parse(storedJson);
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.profiles)) {
    return undefined;
  }
  const lifetimes = readAuthProfileAuthorizationLifetimes(raw);
  const profiles = new Map<string, unknown>();
  let pending = false;
  for (const [id, value] of Object.entries(raw.profiles)) {
    if (!id.trim() || !isRecord(value)) {
      return undefined;
    }
    if (value.type !== "oauth") {
      const sibling = parseAuthProfileCredential(value);
      if (
        !(sibling?.type === "api_key" && (sibling.key || sibling.keyRef)) &&
        !(sibling?.type === "token" && (sibling.token || sibling.tokenRef))
      ) {
        return undefined;
      }
      profiles.set(id, value);
      continue;
    }
    const credential = inlineAuthProfileCredentialSchema.parse(value);
    if (credential.type !== "oauth") {
      return undefined;
    }
    const claim = isPendingOAuthRefreshFence(credential);
    if (
      credential.provider !== "openai" ||
      credential.authFlow !== "chatgpt-token-sharing" ||
      !credential.accountId ||
      isFailedOAuthRefreshFence(credential)
    ) {
      if (claim) {
        return undefined;
      }
      profiles.set(id, value);
      continue;
    }
    const grant = grants.get(id) ?? {};
    const lifetime = Object.hasOwn(lifetimes, id) ? lifetimes[id] : undefined;
    if (lifetime) {
      if (grant.lifetime && grant.lifetime !== lifetime) {
        return undefined;
      }
      grant.lifetime = lifetime;
      delete lifetimes[id];
      if (claim) {
        grant.claim ??= credential;
      }
    } else {
      if (claim || (grant.original && !isDeepStrictEqual(grant.original, credential))) {
        return undefined;
      }
      grant.original = credential;
    }
    grants.set(id, grant);
    if (claim ? value.idToken !== undefined : !credential.idToken) {
      return undefined;
    }
    pending ||= claim;
    const {
      access: _access,
      refresh: _refresh,
      expires: _expires,
      idToken: _idToken,
      ...binding
    } = value;
    profiles.set(id, binding);
  }
  return { raw, pending, binding: { ...raw, profiles, authorizationLifetimes: lifetimes } };
}

function hasContinuousGrants(grants: Map<string, Grant>, stored: unknown) {
  const current = readAuthProfileAuthorizationLifetimes(stored);
  for (const [profileId, grant] of grants) {
    if (grant.lifetime && grant.lifetime !== current[profileId]) {
      return false;
    }
    if (
      grant.original &&
      grant.lifetime &&
      (!grant.claim ||
        !isSameOAuthRefreshGeneration({ profileId, left: grant.original, right: grant.claim }))
    ) {
      return false;
    }
  }
  return true;
}

export function trackSharedOAuthRefresh(identity: string) {
  const grants = new Map<string, Grant>();
  const seen = new Set<string>();
  let installed: ReturnType<typeof refreshImage>;

  function readImage(raw: unknown): ReturnType<typeof refreshImage> {
    try {
      if (!isRecord(raw) || raw.canonicalPath !== undefined) {
        return undefined;
      }
      const receipt = readSqliteCommitReceipt(raw, {
        domain: "auth-profile-credentials",
        keys: ["store"],
        isFact: (_key, fact) => fact.kind === "postimage",
      });
      if (
        receipt.source.identity !== identity ||
        !receipt.source.incarnation ||
        seen.has(receipt.operationId)
      ) {
        return undefined;
      }
      seen.add(receipt.operationId);
      const fact = receipt.facts.get("store");
      const image = refreshImage(fact?.kind === "postimage" ? fact.value : undefined, grants);
      if (image && (!installed || isDeepStrictEqual(installed.binding, image.binding))) {
        return image;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  return {
    observe(receipt: SqliteCommitReceipt<unknown>) {
      installed = readImage(receipt);
      return installed !== undefined;
    },
    resolve({ admission }: OpenClawStateWorkerContext, incoming: readonly unknown[]) {
      if (!installed || !admission.databasePath || incoming.length < 2) {
        return undefined;
      }
      let latest: ReturnType<typeof refreshImage>;
      let claimed = false;
      for (const receipt of incoming) {
        latest = readImage(receipt);
        if (!latest) {
          return undefined;
        }
        claimed ||= latest.pending;
      }
      if (!claimed || !latest) {
        return undefined;
      }
      try {
        const cell = withExistingOpenClawStateDatabaseReadOnly(
          ({ db }) => inspectAuthProfileJsonCell(db, "store", "shared-state"),
          { path: admission.databasePath },
        );
        admission.assertCurrent();
        if (cell?.status !== "readable" || !hasContinuousGrants(grants, cell.raw)) {
          return undefined;
        }
        if (!installed.pending && isDeepStrictEqual(cell.raw, installed.raw)) {
          return "installed";
        }
        if (!latest.pending && isDeepStrictEqual(cell.raw, latest.raw)) {
          return "incoming";
        }
        return undefined;
      } catch {
        return undefined;
      }
    },
  };
}
