import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";

export type SessionTarget = Readonly<{
  storeScope: string;
  physicalStorePath?: string;
  physicalPaths?: (locator: string, agentId?: string) => readonly string[];
  sessionKey: string;
  aliases: readonly string[];
  agentId: string | undefined;
  incarnation: string | undefined;
}>;

export function sessionTargetOwnersMatch(a: SessionTarget, b: SessionTarget): boolean {
  const physicalPaths = a.physicalPaths ?? b.physicalPaths;
  const storesMatch =
    a.storeScope === b.storeScope ||
    (physicalPaths !== undefined &&
      physicalPaths(a.storeScope, a.agentId).some((path) =>
        physicalPaths(b.storeScope, b.agentId).includes(path),
      ));
  return (
    storesMatch &&
    (!a.agentId || !b.agentId || normalizeAgentId(a.agentId) === normalizeAgentId(b.agentId))
  );
}

export function captureSessionTarget(params: {
  storeScope: string;
  physicalStorePath?: string;
  physicalPaths?: SessionTarget["physicalPaths"];
  sessionKey: string;
  aliases?: Iterable<string | undefined>;
  agentId?: string;
  incarnation?: string;
}): SessionTarget {
  const storeScope = params.storeScope.trim();
  const sessionKey = params.sessionKey.trim();
  if (!storeScope || !sessionKey) {
    throw new Error("Session target requires store scope and canonical key");
  }
  return Object.freeze({
    storeScope,
    ...(params.physicalStorePath ? { physicalStorePath: params.physicalStorePath } : {}),
    ...(params.physicalPaths ? { physicalPaths: params.physicalPaths } : {}),
    sessionKey,
    aliases: Object.freeze(
      [
        ...new Set(
          [sessionKey, ...(params.aliases ?? []), params.incarnation].flatMap((value) =>
            value?.trim() ? [value.trim()] : [],
          ),
        ),
      ].toSorted(),
    ),
    agentId: params.agentId ?? parseAgentSessionKey(sessionKey)?.agentId,
    incarnation: params.incarnation,
  });
}

export type IdentityTarget = {
  scope: string;
  identities: Iterable<string | undefined>;
  agentId?: string;
};
export type TargetInput = { target: SessionTarget } | IdentityTarget;
export function targetFrom(input: TargetInput): SessionTarget {
  if ("target" in input) {
    return input.target;
  }
  const aliases = [...input.identities].flatMap((value) => (value?.trim() ? [value.trim()] : []));
  const sessionKey = aliases.find((key) => key.startsWith("agent:")) ?? aliases[0];
  if (!sessionKey) {
    throw new Error("Session target requires an identity");
  }
  return captureSessionTarget({
    storeScope: input.scope,
    sessionKey,
    aliases,
    agentId: input.agentId,
  });
}
