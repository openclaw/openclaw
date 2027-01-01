import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readAuthProfileAuthorizationLifetimes } from "../agents/auth-profiles/authorization-lifetime.js";
import { inlineAuthProfileCredentialSchema } from "../agents/auth-profiles/credential-schema.js";
import {
  isFailedOAuthRefreshFence,
  isPendingOAuthRefreshFence,
} from "../agents/auth-profiles/oauth-refresh-marker.js";
import { inspectAuthProfileJsonCell } from "../agents/auth-profiles/sqlite-json.js";
import {
  readSqliteCommitReceipt,
  type SqliteCommitReceipt,
} from "../infra/sqlite-commit-receipt.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "./openclaw-state-db-readonly.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";

function refreshImage(raw: unknown) {
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.profiles)) {
    return undefined;
  }
  const lifetimes = readAuthProfileAuthorizationLifetimes(raw);
  const profiles = new Map<string, unknown>();
  let pending = false;
  for (const [id, value] of Object.entries(raw.profiles)) {
    const parsed = inlineAuthProfileCredentialSchema.safeParse(value);
    if (!id.trim() || !parsed.success || !isRecord(value)) {
      return undefined;
    }
    const credential = parsed.data;
    if (
      credential.type !== "oauth" ||
      !Object.hasOwn(lifetimes, id) ||
      credential.provider !== "openai" ||
      credential.authFlow !== "chatgpt-token-sharing" ||
      !credential.accountId ||
      isFailedOAuthRefreshFence(credential)
    ) {
      if (credential.type === "oauth" && isPendingOAuthRefreshFence(credential)) {
        return undefined;
      }
      profiles.set(id, value);
      continue;
    }
    const claim = isPendingOAuthRefreshFence(credential);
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
  const store = { ...raw };
  for (const key of ["order", "lastGood", "usageStats"]) {
    if (store[key] === undefined) {
      delete store[key];
    }
  }
  return { raw: store, pending, binding: { ...store, profiles } };
}

export function trackSharedOAuthRefresh(identity: string) {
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
      const image = refreshImage(fact?.kind === "postimage" ? fact.value : undefined);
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
      if (!claimed || !latest || latest.pending) {
        return undefined;
      }
      try {
        const cell = withExistingOpenClawStateDatabaseReadOnly(
          ({ db }) => inspectAuthProfileJsonCell(db, "store", "shared-state"),
          { path: admission.databasePath },
        );
        admission.assertCurrent();
        if (cell?.status !== "readable") {
          return undefined;
        }
        if (!installed.pending && isDeepStrictEqual(cell.raw, installed.raw)) {
          return "installed";
        }
        if (isDeepStrictEqual(cell.raw, latest.raw)) {
          return "incoming";
        }
        return undefined;
      } catch {
        return undefined;
      }
    },
  };
}
