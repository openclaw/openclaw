import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ModelCatalogTarget } from "../../../packages/gateway-protocol/src/index.js";
import { isIncognitoSessionKey } from "../../../src/shared/incognito-session-key.js";
import { operatorScopeSatisfied } from "../../../src/shared/operator-scope-compat.js";
import type { GatewayHelloOk } from "../api/gateway-connect-plan.ts";
import { getSafeLocalStorage } from "../local-storage.ts";

const KEY = "openclaw.control.modelRevision.v1";
const REVISION = /^[A-Za-z0-9_-]{43}$/;
const MAX_AGE_MS = 30 * 86_400_000;

export type RevisionClient = {
  readonly gatewayUrl: string;
  readonly offlineRecoveryScope: string | undefined;
  readonly offlineRecoveryRetired: boolean;
};

function revisionBinding(client: RevisionClient, target: ModelCatalogTarget, owner?: string) {
  const origin = globalThis.location?.origin;
  if (
    !origin ||
    origin === "null" ||
    !owner ||
    !REVISION.test(owner) ||
    client.offlineRecoveryRetired ||
    "shortId" in target ||
    !target.sessionKey ||
    isIncognitoSessionKey(target.sessionKey)
  ) {
    return undefined;
  }
  const url = new URL(client.gatewayUrl);
  if (
    (url.protocol !== "ws:" && url.protocol !== "wss:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return undefined;
  }
  return (revision: string, savedAt: number) =>
    bytesToHex(
      sha256(
        new TextEncoder().encode(
          JSON.stringify([
            origin,
            url.href,
            owner,
            target.agentId,
            target.sessionKey,
            revision,
            savedAt,
          ]),
        ),
      ),
    );
}

export function readModelRevision(client: RevisionClient, target: ModelCatalogTarget): string {
  try {
    const tag = revisionBinding(client, target, client.offlineRecoveryScope);
    const raw = tag && getSafeLocalStorage()?.getItem(KEY);
    if (tag && raw && raw.length <= 256) {
      const value: unknown = JSON.parse(raw);
      if (isRecord(value)) {
        const { savedAt, revision, binding } = value;
        if (
          typeof savedAt === "number" &&
          Number.isSafeInteger(savedAt) &&
          savedAt <= Date.now() &&
          Date.now() - savedAt <= MAX_AGE_MS &&
          typeof revision === "string" &&
          REVISION.test(revision) &&
          binding === tag(revision, savedAt)
        ) {
          return revision;
        }
      }
    }
  } catch {}
  return "";
}

export function saveModelRevision(
  client: RevisionClient & { readonly auth: GatewayHelloOk["auth"] | null },
  target: ModelCatalogTarget,
  revision: string,
) {
  try {
    const auth = client.auth;
    if (
      auth?.role !== "operator" ||
      (auth.method !== "token" && auth.method !== "device-token") ||
      !operatorScopeSatisfied("operator.read", auth.scopes)
    ) {
      return;
    }
    const tag = revisionBinding(client, target, auth.recoveryScope);
    if (tag) {
      const savedAt = Date.now();
      getSafeLocalStorage()?.setItem(
        KEY,
        JSON.stringify({ savedAt, revision, binding: tag(revision, savedAt) }),
      );
    }
  } catch {}
}
