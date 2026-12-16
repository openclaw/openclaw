import { createHmac } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { isAbsolute } from "node:path";
import {
  gitCoauthorOrganizationPolicy,
  normalizeGitCoauthorEmail,
  normalizeGitCoauthorName,
  OCE_GIT_COAUTHOR_POLICY,
} from "../../packages/gateway-protocol/src/schema/git-coauthor-identity.js";
import type { GatewayTrustedProxyConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { safeEqualSecret } from "../security/secret-equal.js";
import {
  delegatedProfileAuthority,
  isDelegatedUserSubject,
  type DelegatedUserIdentity,
} from "../state/user-profile-delegation.js";
import { getHeader } from "./http-header-value.js";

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
    } catch {}
    if (revision !== nextRevision || owner.value !== value) {
      owner.generation += 1;
      owner.value = value;
      revision = nextRevision;
    }
  };
  refresh();
  const poll = setInterval(refresh, 1000);
  poll.unref();
  credentials.set(path, owner);
  return owner;
}

export function disposeGatewayDelegationCredentials(): void {
  for (const owner of credentials.values()) {
    owner.generation += 1;
    owner.value = undefined;
    owner.stop();
  }
  credentials.clear();
}

type VerifiedAccountProfile = Readonly<{ email: string; name?: string }>;

export type GatewayDelegation = Readonly<{
  identity: DelegatedUserIdentity;
  accountProfile?: VerifiedAccountProfile;
  scopes: readonly string[];
  credentialFile: string;
  isCurrent: () => boolean;
}>;

function verifyAccountProfile(
  assertion: string | string[] | undefined,
  subject: string,
  key: string,
): VerifiedAccountProfile | undefined {
  const envelope =
    typeof assertion === "string"
      ? /^v1\.([A-Za-z0-9_-]{1,1400})\.([0-9a-f]{64})$/u.exec(assertion)
      : null;
  const payload = envelope?.[1];
  const mac = envelope?.[2];
  if (!payload || !mac) {
    return undefined;
  }
  const expected = createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify([OCE_GIT_COAUTHOR_POLICY, subject, payload]))
    .digest("hex");
  if (!safeEqualSecret(mac, expected)) {
    return undefined;
  }
  try {
    const decoded: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(payload, "base64url")),
    );
    if (!Array.isArray(decoded) || decoded.length !== 2) {
      return undefined;
    }
    const email = normalizeGitCoauthorEmail(decoded[1]);
    if (!email) {
      return undefined;
    }
    const name = normalizeGitCoauthorName(decoded[0]);
    return name && name.toLowerCase() !== email ? { name, email } : { email };
  } catch {
    return undefined;
  }
}

export function hasGatewayDelegationClaim(req?: IncomingMessage, userHeader?: string): boolean {
  return Boolean(
    req &&
    (getHeader(req, "x-occ-browser-key") !== undefined ||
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
  if (
    !delegation ||
    !isAbsolute(delegation.credentialFile) ||
    !isDelegatedUserSubject(user) ||
    (scope !== "operator.admin" && scope !== "operator.sessions.write") ||
    !key ||
    !/^[0-9a-f]{64}$/u.test(key)
  ) {
    return undefined;
  }
  const owner = credentialOwner(delegation.credentialFile);
  if (!owner.value || !safeEqualSecret(owner.value, key)) {
    return undefined;
  }
  const generation = owner.generation;
  const identity: DelegatedUserIdentity = { authority: delegatedProfileAuthority, subject: user };
  const mapping = config.gitCoauthor;
  const accountProfile =
    mapping && gitCoauthorOrganizationPolicy(config.userHeader, mapping) === OCE_GIT_COAUTHOR_POLICY
      ? verifyAccountProfile(req.headers["x-occ-git-coauthor-assertion"], user, owner.value)
      : undefined;
  return Object.freeze({
    identity,
    ...(accountProfile ? { accountProfile: Object.freeze(accountProfile) } : {}),
    scopes: Object.freeze([scope]),
    credentialFile: delegation.credentialFile,
    isCurrent: () => owner.generation === generation && owner.value !== undefined,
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
