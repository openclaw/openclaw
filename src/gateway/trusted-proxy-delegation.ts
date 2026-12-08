import { createHmac } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { isAbsolute } from "node:path";
import type { GatewayTrustedProxyConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { safeEqualSecret } from "../security/secret-equal.js";
import {
  delegatedProfileAuthority,
  isDelegatedUserSubject,
  type DelegatedUserIdentity,
} from "../state/user-profile-delegation.js";
import { getHeader } from "./http-header-value.js";

const AUTOMATION_REQUESTER_HEADER = "x-occ-automation-requester";
const automationRequesterPattern = /^[A-Za-z0-9_-]{43,2048}$/u;

export const GATEWAY_DELEGATION_DENIED = "trusted_proxy_delegation_denied";

type CredentialOwner = { value?: string; generation: number; stop: () => void };
const credentials = new Map<string, CredentialOwner>();

function credentialOwner(path: string): CredentialOwner {
  const existing = credentials.get(path);
  if (existing) {
    return existing;
  }
  let revision: string | undefined;
  const owner: CredentialOwner = { generation: 0, stop: () => clearInterval(poll) };
  const refresh = () => {
    let nextRevision: string | undefined;
    let value: string | undefined;
    try {
      const stat = statSync(path, { bigint: true });
      nextRevision = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
      const content = readFileSync(path, "utf8").replace(/\r?\n$/u, "");
      if (/^[0-9a-f]{64}$/u.test(content)) {
        value = content;
      }
    } catch {
      // An unreadable or removed revision credential revokes its existing grants.
    }
    if (revision !== nextRevision || owner.value !== value) {
      owner.generation += 1;
      owner.value = value;
      revision = nextRevision;
    }
  };
  // Snapshot before admission: watchFile's asynchronous initial stat can miss a
  // replacement immediately after the first grant. Polling follows projected
  // secret symlinks without putting filesystem reads on request paths.
  refresh();
  const poll = setInterval(refresh, 1000);
  poll.unref();
  credentials.set(path, owner);
  return owner;
}

function captureCredentialCurrentness(owner: CredentialOwner): () => boolean {
  const generation = owner.generation;
  return () => owner.generation === generation && owner.value !== undefined;
}

export function disposeGatewayDelegationCredentials(): void {
  for (const owner of credentials.values()) {
    owner.generation += 1;
    owner.value = undefined;
    owner.stop();
  }
  credentials.clear();
}

export type GatewayDelegation = Readonly<{
  identity: DelegatedUserIdentity;
  scopes: readonly string[];
  credentialFile: string;
  automationRequester?: string;
  isCurrent: () => boolean;
}>;

/** Reserved claims are terminal even when another native credential is valid. */
export function hasGatewayDelegationClaim(req?: IncomingMessage, userHeader?: string): boolean {
  return Boolean(
    req &&
    (getHeader(req, "x-occ-browser-key") !== undefined ||
      getHeader(req, AUTOMATION_REQUESTER_HEADER) !== undefined ||
      ["x-occ-identity", userHeader].some(
        (header) =>
          header && getHeader(req, header)?.trim().startsWith(`${delegatedProfileAuthority}:`),
      )),
  );
}

export function authorizeGatewayDelegation(
  req: IncomingMessage,
  config: GatewayTrustedProxyConfig,
  user: string,
): GatewayDelegation | undefined {
  const delegation = config.delegation;
  const scope = getHeader(req, "x-openclaw-scopes");
  const key = getHeader(req, "x-occ-browser-key");
  const automationRequester = getHeader(req, AUTOMATION_REQUESTER_HEADER);
  if (
    !delegation ||
    !isAbsolute(delegation.credentialFile) ||
    !isDelegatedUserSubject(user) ||
    (scope !== "operator.admin" && scope !== "operator.sessions.write") ||
    !key ||
    !/^[0-9a-f]{64}$/u.test(key) ||
    (automationRequester !== undefined &&
      (scope !== "operator.admin" || !automationRequesterPattern.test(automationRequester)))
  ) {
    return undefined;
  }
  const owner = credentialOwner(delegation.credentialFile);
  if (!owner.value || !safeEqualSecret(owner.value, key)) {
    return undefined;
  }
  const identity: DelegatedUserIdentity = { authority: delegatedProfileAuthority, subject: user };
  return Object.freeze({
    identity,
    scopes: Object.freeze([scope]),
    credentialFile: delegation.credentialFile,
    ...(automationRequester ? { automationRequester } : {}),
    isCurrent: captureCredentialCurrentness(owner),
  });
}

export function isGatewayDelegationCurrent(
  grant: GatewayDelegation,
  config: OpenClawConfig,
): boolean {
  const auth = config.gateway?.auth;
  const delegation = auth?.trustedProxy?.delegation;
  return (
    grant.isCurrent() &&
    auth?.mode === "trusted-proxy" &&
    delegation?.credentialFile === grant.credentialFile
  );
}

function configuredAutomationVerifier(config: OpenClawConfig) {
  const verifier = config.gateway?.auth?.trustedProxy?.delegation?.automationVerifier;
  if (!verifier) {
    return undefined;
  }
  try {
    const url = new URL(verifier.url);
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) {
      return { url, caFile: verifier.caFile };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function hasDelegatedAutomationVerifier(
  requester: string | undefined,
  config: OpenClawConfig,
): boolean {
  return Boolean(requester && configuredAutomationVerifier(config));
}

/** A successful response proves current OCC Agent access, independently of the browser. */
export async function verifyDelegatedAutomationRequester(
  delegation: Pick<GatewayDelegation, "identity" | "scopes" | "automationRequester">,
  config: OpenClawConfig,
): Promise<"allowed" | "denied" | "unavailable"> {
  const verifier = configuredAutomationVerifier(config);
  const auth = config.gateway?.auth;
  const file = auth?.trustedProxy?.delegation?.credentialFile;
  if (
    !verifier ||
    auth?.mode !== "trusted-proxy" ||
    !file ||
    !isAbsolute(file) ||
    !delegation.automationRequester ||
    !delegation.scopes.includes("operator.admin")
  ) {
    return "denied";
  }
  const owner = credentialOwner(file);
  const isCurrent = captureCredentialCurrentness(owner);
  if (!owner.value) {
    return "denied";
  }
  const token = createHmac("sha256", Buffer.from(owner.value, "hex"))
    .update("openclaw:delegated-automation-verifier:v1")
    .digest("base64url");
  const data = JSON.stringify({
    requester: delegation.automationRequester,
    subject: delegation.identity.subject,
  });
  try {
    const { url, caFile } = verifier;
    const ca = caFile ? readFileSync(caFile) : undefined;
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        url,
        {
          method: "POST",
          signal: AbortSignal.timeout(5_000),
          ca,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(data),
          },
        },
        (response) => {
          response.destroy();
          resolve(response.statusCode);
        },
      );
      req.once("error", reject);
      req.end(data);
    });
    if (status === 204 && isCurrent()) {
      return "allowed";
    }
    if (status === 401 || status === 403 || status === 404) {
      return "denied";
    }
  } catch {
    return "unavailable";
  }
  return "unavailable";
}
