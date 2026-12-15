import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { AuthProfileAuthorizationError } from "./authorization-contract.js";
import { readAuthProfileAuthorizationLifetime } from "./authorization-lifetime.js";
import { isOAuthRefreshFence, isPendingOAuthRefreshFence } from "./oauth-refresh-marker.js";

export type AuthProfileAuthorizationFact = {
  incarnation?: string;
  status: "absent" | "ready" | "pending" | "retired";
  expires?: number;
};

export function hasOAuthRefreshMaterial(refresh: unknown): boolean {
  return typeof refresh === "string" && refresh.length > 0;
}

function projectAuthProfileAuthorization(
  raw: unknown,
  profileId: string,
): AuthProfileAuthorizationFact {
  const incarnation = readAuthProfileAuthorizationLifetime(raw, profileId);
  const credential =
    isRecord(raw) && isRecord(raw.profiles) && Object.hasOwn(raw.profiles, profileId)
      ? raw.profiles[profileId]
      : undefined;
  if (!isRecord(credential)) {
    return { incarnation, status: "absent" };
  }
  if (isRecord(credential.setup) && credential.setup.replacement === true) {
    return { incarnation, status: "retired" };
  }
  if (
    credential.type === "oauth" &&
    typeof credential.access === "string" &&
    (credential.refresh === undefined || typeof credential.refresh === "string") &&
    typeof credential.expires === "number"
  ) {
    const marker = {
      type: "oauth",
      access: credential.access,
      refresh: credential.refresh ?? "",
      expires: credential.expires,
    } satisfies Parameters<typeof isOAuthRefreshFence>[0];
    const status = isPendingOAuthRefreshFence(marker)
      ? "pending"
      : isOAuthRefreshFence(marker)
        ? "retired"
        : "ready";
    return {
      incarnation,
      status,
      ...(!hasOAuthRefreshMaterial(credential.refresh) ? { expires: credential.expires } : {}),
    };
  }
  if (credential.type === "api_key" && (credential.key || credential.keyRef)) {
    return { incarnation, status: "ready" };
  }
  if (credential.type === "token" && (credential.token || credential.tokenRef)) {
    return {
      incarnation,
      status: "ready",
      ...(typeof credential.expires === "number" ? { expires: credential.expires } : {}),
    };
  }
  return { incarnation, status: "retired" };
}

type Observation = { revision: object; fact?: AuthProfileAuthorizationFact; references: number };
type Publication = {
  profiles: Map<string, Observation>;
  pending: number;
  uncertain: boolean;
  publicationRevision: object;
  aliases: Set<string>;
};
const publications = new Map<string, Publication>();
const publicationAliases = new Map<string, string>();
function publication(databasePath: string): Publication {
  let owner = publications.get(databasePath);
  if (!owner) {
    owner = {
      profiles: new Map(),
      pending: 0,
      uncertain: false,
      publicationRevision: {},
      aliases: new Set(),
    };
    publications.set(databasePath, owner);
  }
  return owner;
}
function registerPublicationAlias(
  databasePath: string,
  aliasPath: string,
  owner: Publication,
): void {
  if (aliasPath !== databasePath) {
    owner.aliases.add(aliasPath);
    publicationAliases.set(aliasPath, databasePath);
  }
}
function prune(databasePath: string, owner: Publication): void {
  if (!owner.profiles.size && !owner.pending && !owner.uncertain) {
    for (const alias of owner.aliases) {
      if (publicationAliases.get(alias) === databasePath) {
        publicationAliases.delete(alias);
      }
    }
    publications.delete(databasePath);
  }
}
export function prepareAuthProfileAuthorizationRefresh(
  admittedDatabasePath: string,
): ((raw: unknown) => void) | undefined {
  if (publications.size === 0) {
    return undefined;
  }
  const databasePath = publicationAliases.get(admittedDatabasePath) ?? admittedDatabasePath;
  const owner = publications.get(databasePath);
  if (
    !owner ||
    owner.pending ||
    owner.uncertain ||
    ![...owner.profiles.values()].some((observation) => observation.fact !== undefined)
  ) {
    return undefined;
  }
  const revision = owner.publicationRevision;
  return (raw: unknown) => {
    if (
      publications.get(databasePath) !== owner ||
      owner.pending ||
      owner.uncertain ||
      owner.publicationRevision !== revision
    ) {
      return;
    }
    let changed = false;
    for (const [profileId, observation] of owner.profiles) {
      if (observation.fact === undefined) {
        continue;
      }
      const fact = projectAuthProfileAuthorization(raw, profileId);
      if (!isDeepStrictEqual(observation.fact, fact)) {
        observation.fact = fact;
        changed = true;
      }
    }
    if (changed) {
      owner.publicationRevision = {};
    }
  };
}

export function publishAuthProfileAuthorization(inputPath: string, raw: unknown): void {
  const databasePath = resolvePathViaExistingAncestorSync(inputPath);
  const owner = publications.get(databasePath);
  if (!owner) {
    return;
  }
  let changed = false;
  for (const [profileId, observation] of owner.profiles) {
    const fact = projectAuthProfileAuthorization(raw, profileId);
    if (!isDeepStrictEqual(observation.fact, fact)) {
      observation.fact = fact;
      observation.revision = {};
      changed = true;
    }
  }
  if (changed) {
    owner.publicationRevision = {};
  }
}

export function fenceAuthProfileAuthorizationWrite(inputPath: string) {
  const databasePath = resolvePathViaExistingAncestorSync(inputPath);
  const owner = publication(databasePath);
  registerPublicationAlias(databasePath, path.resolve(inputPath), owner);
  owner.pending++;
  owner.publicationRevision = {};
  for (const observation of owner.profiles.values()) {
    observation.revision = {};
  }
  let settled = false;
  return (known: boolean, raw?: unknown) => {
    if (settled) {
      return;
    }
    settled = true;
    owner.uncertain ||= !known;
    if (known && raw !== undefined) {
      publishAuthProfileAuthorization(databasePath, raw);
    }
    owner.pending--;
    owner.publicationRevision = {};
    for (const observation of owner.profiles.values()) {
      observation.revision = {};
    }
    prune(databasePath, owner);
  };
}

export function retainAuthProfileAuthorizationObservation(inputPath: string, profileId: string) {
  const databasePath = resolvePathViaExistingAncestorSync(inputPath);
  const owner = publication(databasePath);
  registerPublicationAlias(databasePath, path.resolve(inputPath), owner);
  let observation = owner.profiles.get(profileId);
  if (!observation) {
    observation = { revision: {}, references: 0 };
    owner.profiles.set(profileId, observation);
  }
  const retained = observation;
  retained.references++;
  let disposed = false;
  const assertSettled = () => {
    if (disposed) {
      throw new AuthProfileAuthorizationError("retired");
    }
    if (owner.pending || owner.uncertain) {
      throw new AuthProfileAuthorizationError("unavailable");
    }
  };
  return {
    readFact() {
      assertSettled();
      return retained.fact;
    },
    prepareRead() {
      assertSettled();
      const revision = retained.revision;
      return (raw: unknown) => {
        assertSettled();
        if (retained.revision !== revision) {
          throw new AuthProfileAuthorizationError("unavailable");
        }
        const fact = projectAuthProfileAuthorization(raw, profileId);
        retained.fact = fact;
        return fact;
      };
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      if (--retained.references === 0) {
        owner.profiles.delete(profileId);
      }
      prune(databasePath, owner);
    },
  };
}
