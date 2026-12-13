import { expectDefined } from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionsResolveCandidate,
  type SessionsResolveParams,
} from "../../packages/gateway-protocol/src/index.js";
import {
  controlUiSessionSlug,
  SESSION_UUID_SUFFIX_RE,
  SHORT_SESSION_ID_RE,
} from "../../packages/session-url-contract/src/index.js";
import { listAgentIds } from "../agents/agent-scope.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveSessionPublicShare } from "../config/sessions/session-public-share.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { resolveSessionIdMatchSelection } from "../sessions/session-id-resolution.js";
import { normalizeSessionKeyPreservingOpaquePeerIds } from "../sessions/session-key-utils.js";
import { parseSessionLabel } from "../sessions/session-label.js";
import { hasOperatorBoundary } from "./operator-role-policy.js";
import type { GatewayClient } from "./server-methods/types.js";
import { resolveTelegramSessionGroup } from "./session-channel-group.js";
import {
  prepareTelegramSessionReads,
  prepareTelegramSessionListMembership,
} from "./session-channel-read.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";
import { invalidSessionRequest } from "./session-request-error.js";
import { withReadySessionRows, type SessionRowReadView } from "./session-row-prepared-read.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import {
  authorizeIncognitoSessionTarget,
  type SessionSharingTarget,
} from "./session-sharing-policy.js";
import {
  prepareSessionMutationFacts,
  SessionMutationFactsUnavailableError,
  type PreparedSessionSourceFacts,
  type SessionFactsRead,
} from "./session-sharing-preparation.js";
import { prepareProjectedSessionSharing } from "./session-sharing-read.js";
import { resolveSessionStoreKey } from "./session-store-key.js";
import { resolveGatewaySessionDisplayName } from "./session-utils-display.js";
import { filterAndSortSessionEntries, prepareSessionRowSelection } from "./session-utils-list.js";
import { resolveDeletedAgentIdFromSessionKey } from "./session-utils-store.js";

export type SessionsResolveResult =
  | ({ ok: true } & SessionsResolveCandidate)
  | { ok: true; missing: true }
  | { ok: true; ambiguous: true; candidates: SessionsResolveCandidate[] }
  | { ok: false; error: ErrorShape };

type SessionResolveLookup = Parameters<SessionRowProjection["capture"]>[0];

class SessionResolvePreparationRequired extends Error {
  constructor(readonly queries: SessionResolveLookup[]) {
    super("Session metadata must be prepared before resolution");
  }
}

function resolveSessionVisibilityFilterOptions(p: SessionsResolveParams) {
  return {
    includeGlobal: p.includeGlobal === true,
    includeUnknown: p.includeUnknown === true,
    spawnedBy: p.spawnedBy,
    agentId: p.agentId,
  };
}

function validateSessionAgentExists(
  cfg: OpenClawConfig,
  key: string,
  acpMeta?: SessionEntry["acp"] | null,
): SessionsResolveResult | null {
  const deletedAgentId = resolveDeletedAgentIdFromSessionKey(cfg, key, acpMeta);
  if (deletedAgentId === null) {
    return null;
  }
  return invalidSessionRequest(`Agent "${deletedAgentId}" no longer exists in configuration`);
}

function sessionResolveCandidate(
  key: string,
  entry: SessionEntry,
  agentId: string,
): SessionsResolveCandidate {
  const displayName = resolveGatewaySessionDisplayName(key, entry);
  return {
    key,
    agentId: normalizeAgentId(agentId),
    ...(displayName ? { displayName } : {}),
    ...(entry.boardFace ? { boardFace: entry.boardFace } : {}),
    ...(entry.boardPresentation ? { boardPresentation: entry.boardPresentation } : {}),
  };
}

function sessionReferenceKey(cfg: OpenClawConfig, p: SessionsResolveParams) {
  const referenceKey = normalizeSessionKeyPreservingOpaquePeerIds(p.reference!.key);
  const parsed = parseAgentSessionKey(referenceKey);
  const sameAgent = !p.agentId || !parsed || parsed.agentId === normalizeAgentId(p.agentId);
  return sameAgent
    ? resolveSessionStoreKey({ cfg, sessionKey: referenceKey, storeAgentId: p.agentId })
    : referenceKey;
}

function sessionUrlCandidates(projection: SessionRowProjection, p: SessionsResolveParams) {
  const shortId = normalizeOptionalString(p.shortId);
  if (!p.reference && !shortId) {
    return undefined;
  }
  const { cfg, scope } = projection.state;
  return projection.findUrlCandidates(
    p.reference
      ? { key: sessionReferenceKey(cfg, p), slug: normalizeOptionalString(p.reference.slug) }
      : { shortId: shortId! },
    scope({ agentId: p.agentId }).agentId,
  );
}

/** Prepare session facts, then resolve and consume against current caller state without a yield. */
export async function withPreparedSessionResolve<T>(
  params: Parameters<typeof resolveSessionKeyFromResolveParams>[0] & { isCurrent?: () => boolean },
  consume: (result: SessionsResolveResult) => T,
): Promise<T> {
  const { projection, p } = params;
  // An exact key is a proof-of-knowledge read: its membership comes from committed SQLite.
  // Anonymous public reads and callers without an operator boundary never consult membership.
  const key = normalizeOptionalString(p.key);
  const startCfg = projection.getPolicyConfig();
  const keyAgent = key && resolveRequestedSessionAgentId(startCfg, key, p.agentId, "read");
  // Incognito keys are gated pre-dispatch and keep the same not-found path as before.
  let keyAccess: SessionFactsRead<PreparedSessionSourceFacts> | undefined;
  const prepare = async () => {
    keyAccess =
      key &&
      !isIncognitoSessionKey(key) &&
      keyAgent &&
      keyAgent.ok &&
      hasOperatorBoundary(params.client, startCfg)
        ? await prepareSessionMutationFacts({
            cfg: startCfg,
            sessionKey: key,
            agentId: keyAgent.agentId,
            allowMissing: true,
          })
        : undefined;
    const access = keyAccess;
    const keyFacts = access ? () => access.readCurrent(projection.state.cfg) : undefined;
    const assertCurrent = () => {
      if (params.isCurrent?.() === false) {
        throw new Error(
          "Session projection changed while resolving the session; retry the request",
        );
      }
    };
    const pending = new Map<string, SessionResolveLookup>();
    // A literal key wins before its title fallback; unrelated archives stay cold.
    let selectionParams = normalizeOptionalString(p.reference?.slug)
      ? { ...p, reference: { key: p.reference!.key }, allowMissing: true }
      : p;
    const referenceFallback = new Error("Session reference needs title fallback");
    let candidateKeys: ReadonlySet<string> | undefined;
    const sessionId = normalizeOptionalString(p.sessionId);
    const label = parseSessionLabel(p.label);
    let lookup: Awaited<ReturnType<SessionRowProjection["readLookup"]>> | undefined;
    const topologyChanged = new Error("Session lookup topology changed");
    const resolve = (preparedRead: SessionRowReadView) => {
      assertCurrent();
      if (lookup && !lookup.isCurrent()) {
        throw topologyChanged;
      }
      const result = resolveSessionKeyFromResolveParams({
        ...params,
        keyFacts,
        p: selectionParams,
        candidateKeys,
        preparedRead,
      });
      if (selectionParams !== p && result.ok && "missing" in result) {
        selectionParams = p;
        throw referenceFallback;
      }
      return consume(result);
    };
    while (true) {
      try {
        if (!key && !lookup && (sessionId || label.ok)) {
          // Readiness admits stores; the indexed lookup never drains unrelated row metadata.
          await withReadySessionRows(
            projection,
            () => [],
            () => undefined,
          );
          lookup = await projection.readLookup(
            sessionId
              ? { kind: "session-id-or-key", sessionIdOrKey: sessionId }
              : { kind: "label", label: label.ok ? label.label : "" },
            p.agentId,
          );
          candidateKeys = new Set(lookup.queries.map((query) => query.key));
          for (const query of lookup.queries) {
            pending.set(JSON.stringify([query.agentId, query.key, query.storePath]), query);
          }
        }
        const queries = (cfg: OpenClawConfig) => {
          const selected = [
            ...pending.values(),
            ...(sessionUrlCandidates(projection, selectionParams) ?? []),
          ];
          if (key) {
            const agent = resolveRequestedSessionAgentId(cfg, key, p.agentId, "read");
            if (agent.ok) {
              selected.push({ key, agentId: agent.agentId });
            }
          }
          return selected;
        };
        if (params.client?.authenticatedUserProfile) {
          // URL resolution precedes history on a fresh browser connection. Prepare
          // the same channel authority before discovery filters hide the target.
          const groups = await withReadySessionRows(projection, queries, (read) =>
            queries(read.state.cfg).flatMap((query) => {
              const record = read.describe(query);
              const group =
                record &&
                resolveTelegramSessionGroup(record.key, record.storedEntry ?? record.entry);
              return group ? [group] : [];
            }),
          );
          if (!key && !p.reference && !p.shortId) {
            await prepareTelegramSessionListMembership(projection, params.client);
          } else {
            await prepareTelegramSessionReads({
              client: params.client,
              cfg: projection.getPolicyConfig(),
              runtimeConfig: projection.state.cfg,
              getConfig: () => projection.getPolicyConfig(),
              groups,
            });
          }
        }
        return await withReadySessionRows(
          projection,
          queries,
          resolve,
          // Discovery needs current selection metadata, not every session's display row.
          {
            committedAccess: access !== undefined,
            selection:
              !key && !p.reference && !p.shortId && candidateKeys === undefined
                ? { metadataOnly: true }
                : false,
          },
        );
      } catch (error) {
        if (error === referenceFallback) {
          continue;
        }
        if (error === topologyChanged) {
          lookup = undefined;
          candidateKeys = undefined;
          pending.clear();
          continue;
        }
        if (!(error instanceof SessionResolvePreparationRequired)) {
          throw error;
        }
        for (const query of error.queries) {
          pending.set(JSON.stringify([query.agentId, query.key, query.storePath]), query);
        }
      }
    }
  };
  try {
    // Indexed URL/key reads prepare only their candidates, independent of roster refreshes.
    return await (p.key || p.reference || p.shortId
      ? prepare()
      : projection.withSelectionPreparation(prepare));
  } catch (error) {
    if (!(error instanceof SessionMutationFactsUnavailableError)) {
      throw error;
    }
    return consume({
      ok: false,
      error: errorShape(ErrorCodes.UNAVAILABLE, error.message, { retryable: true }),
    });
  } finally {
    keyAccess?.release();
  }
}

export function resolveSessionKeyFromResolveParams(params: {
  client: GatewayClient | null;
  projection: SessionRowProjection;
  p: SessionsResolveParams;
  /** Anonymous HTTP audience sees only current publication grants, never operator discovery. */
  publicOnly?: boolean;
  candidateKeys?: ReadonlySet<string>;
  preparedRead?: SessionRowReadView;
  /** Exact-key sharing facts from the request's committed read; discovery uses the projection. */
  keyFacts?: () => { target: SessionSharingTarget | null; membership: ReadonlySet<string> };
}): SessionsResolveResult {
  const { client, p, projection } = params;
  const noSessionFoundResult = (message: string): SessionsResolveResult =>
    p.allowMissing ? { ok: true, missing: true } : invalidSessionRequest(message);
  const { cfg, policyConfig } = projection.state;
  const keyFacts = params.keyFacts?.();
  const configuredAgentIds = new Set(listAgentIds(cfg));
  const sharing = prepareProjectedSessionSharing({
    cfg: policyConfig,
    client,
    isMember: keyFacts
      ? (_target, identity) => keyFacts.membership.has(identity)
      : (target, identity) => projection.hasMembership(target.storePath, target.storeKey, identity),
  });
  const entryFilter = params.publicOnly
    ? (key: string, entry: SessionEntry) =>
        !isIncognitoSessionKey(key) && Boolean(resolveSessionPublicShare(entry))
    : sharing.entryFilter &&
      ((key: string, _entry: SessionEntry, selected?: { agentId: string }) => {
        const owner = resolveRequestedSessionAgentId(
          cfg,
          key,
          p.agentId ??
            (selected?.agentId && configuredAgentIds.has(selected.agentId)
              ? selected.agentId
              : undefined),
          "read",
        );
        if (!owner.ok) {
          return false;
        }
        // A legacy store key names the same session as its canonical key.
        const target = keyFacts
          ? keyFacts.target?.canonicalKey === key || keyFacts.target?.storeKeys.includes(key)
            ? keyFacts.target
            : null
          : projection.sharingTarget({ key, agentId: owner.agentId });
        return Boolean(target && sharing.canReadTarget(target));
      });
  const prepare = (
    agentId = p.agentId,
    configuredAgentsOnly = false,
    selector?: Parameters<typeof prepareSessionRowSelection>[2],
  ) => {
    const urlCandidates = sessionUrlCandidates(
      projection,
      p.reference && selector?.key !== undefined ? { ...p, reference: { key: selector.key } } : p,
    );
    const candidateKeys = urlCandidates
      ? new Set(urlCandidates.map((query) => query.key))
      : params.candidateKeys;
    return prepareSessionRowSelection(
      projection,
      {
        ...resolveSessionVisibilityFilterOptions(p),
        agentId,
        configuredAgentsOnly,
      },
      candidateKeys === undefined
        ? { ...selector, metadataPrepared: params.preparedRead !== undefined }
        : { candidateKeys, metadataPrepared: params.preparedRead !== undefined },
    );
  };
  const prepareAgentChecks = (
    entries: Array<[string, SessionEntry]>,
    getTarget: ReturnType<typeof prepare>["getTarget"],
  ) => {
    const facts = new Map<SessionEntry, SessionEntry["acp"]>();
    const unresolved: SessionResolveLookup[] = [];
    for (const [candidateKey, entry] of entries) {
      const parsed = parseAgentSessionKey(candidateKey);
      if (
        !parsed ||
        configuredAgentIds.has(parsed.agentId) ||
        !parsed.rest.startsWith("acp:") ||
        parsed.rest.startsWith("acp:binding:")
      ) {
        continue;
      }
      const target = getTarget(candidateKey);
      const current =
        target &&
        projection.capture({
          agentId: target.agentId,
          key: target.key,
          storePath: target.storeTarget.storePath,
        });
      const source = current?.materialized?.source;
      if (source && source.entry === current?.entry) {
        facts.set(entry, source.thinkingProjection.acpMeta);
      } else if (current?.preparedAcpMeta !== undefined) {
        facts.set(entry, current.preparedAcpMeta ?? undefined);
      } else if (current) {
        unresolved.push({
          key: current.key,
          agentId: current.agentId,
          storePath: current.storeTarget.storePath,
        });
      }
    }
    if (unresolved.length) {
      throw new SessionResolvePreparationRequired(unresolved);
    }
    return (candidateKey: string, entry: SessionEntry | undefined) =>
      validateSessionAgentExists(cfg, candidateKey, (entry && facts.get(entry)) ?? null);
  };

  const sessionIdMatches = (agentId?: string) => {
    const prepared = prepare(agentId, false, { sessionIdOrKey: sessionId });
    const matches = filterAndSortSessionEntries({ ...prepared, entryFilter }).filter(
      ([candidateKey, entry]) => entry.sessionId === sessionId || candidateKey === sessionId,
    );
    const checkAgent = prepareAgentChecks(matches, prepared.getTarget);
    return {
      matches: matches.filter(([candidateKey, entry]) => checkAgent(candidateKey, entry) === null),
      getTarget: prepared.getTarget,
    };
  };

  const key = normalizeOptionalString(p.key) ?? "";
  const hasKey = key.length > 0;
  const sessionId = normalizeOptionalString(p.sessionId) ?? "";
  const hasSessionId = sessionId.length > 0;
  const hasLabel = (normalizeOptionalString(p.label) ?? "").length > 0;
  const rawShortId = normalizeOptionalString(p.shortId) ?? "";
  const hasShortId = rawShortId.length > 0;
  const hasReference = p.reference !== undefined;
  const hasSlugHint = p.slugHint !== undefined;
  if (hasSlugHint && !hasShortId) {
    return invalidSessionRequest("slugHint requires shortId");
  }
  const selectionCount = [hasKey, hasSessionId, hasLabel, hasShortId, hasReference].filter(
    Boolean,
  ).length;
  if (selectionCount > 1) {
    return invalidSessionRequest(
      "Provide either key, sessionId, label, shortId, or reference (not multiple)",
    );
  }
  if (selectionCount === 0) {
    return invalidSessionRequest("Either key, sessionId, label, shortId, or reference is required");
  }

  if (p.reference) {
    const exactKey = sessionReferenceKey(cfg, p);
    // URL references are discovery, including exact keys. Keep hidden rows out
    // before choosing a winner; the separate key selector retains its read contract.

    const slug = normalizeOptionalString(p.reference.slug);
    const candidates = (lookupKey?: string) => {
      const prepared = prepare(p.agentId, true, { key: lookupKey });
      const visibleEntries = filterAndSortSessionEntries({
        ...prepared,
        entryFilter,
        opts: { ...resolveSessionVisibilityFilterOptions(p), archived: "all" },
      });
      const checkAgent = prepareAgentChecks(visibleEntries, prepared.getTarget);
      return visibleEntries
        .filter(
          ([candidateKey, entry]) =>
            checkAgent(candidateKey, entry) === null &&
            (lookupKey !== undefined
              ? normalizeSessionKeyPreservingOpaquePeerIds(candidateKey) === lookupKey
              : SESSION_UUID_SUFFIX_RE.test(parseAgentSessionKey(candidateKey)?.rest ?? "") &&
                controlUiSessionSlug(resolveGatewaySessionDisplayName(candidateKey, entry)) ===
                  slug),
        )
        .slice(0, lookupKey !== undefined ? 1 : 10)
        .map(([candidateKey, entry]) =>
          sessionResolveCandidate(
            candidateKey,
            entry,
            expectDefined(prepared.getTarget(candidateKey), "reference session agent").agentId,
          ),
        );
    };
    const exact = candidates(exactKey)[0];
    if (exact) {
      return { ok: true, ...exact };
    }
    const matches = slug ? candidates() : [];
    if (matches.length > 1) {
      return { ok: true, ambiguous: true, candidates: matches };
    }
    const selected = matches[0];
    return selected
      ? { ok: true, ...selected }
      : noSessionFoundResult(`No session found: ${p.reference.key}`);
  }

  if (hasKey) {
    // Exact-key lookup follows the proof-of-knowledge read semantics of get/describe/history;
    // only discovery selectors use list visibility. Incognito keys are gated pre-dispatch.
    const requestedAgent = resolveRequestedSessionAgentId(cfg, key, p.agentId, "read");
    if (!requestedAgent.ok) {
      return requestedAgent;
    }
    if (authorizeIncognitoSessionTarget({ client, sessionKey: key, target: null })) {
      return noSessionFoundResult(`No session found: ${key}`);
    }
    const target = (params.preparedRead ?? projection).describe({
      agentId: requestedAgent.agentId,
      key,
    });
    if (target?.entry) {
      const { entry } = target;
      const spawnedBy = typeof p.spawnedBy === "string" && p.spawnedBy.trim().length > 0;
      if (
        ((hasOperatorBoundary(client, policyConfig) || params.publicOnly) &&
          entryFilter?.(target.key, entry) === false) ||
        (spawnedBy &&
          !filterAndSortSessionEntries({
            ...prepare(requestedAgent.agentId, false, { key: target.key }),
          }).some(([candidate]) => candidate === target.key))
      ) {
        return noSessionFoundResult(`No session found: ${key}`);
      }
      return (
        prepareAgentChecks([[target.key, entry]], () => target)(target.key, entry) ?? {
          ok: true,
          key: target.key,
          agentId: requestedAgent.agentId,
        }
      );
    }
    return noSessionFoundResult(`No session found: ${key}`);
  }

  if (hasSessionId) {
    if (!p.agentId) {
      const ownerTaggedMatches = new Map<
        string,
        {
          agentId: string;
          entry: SessionEntry;
          key: string;
          getTarget: ReturnType<typeof prepare>["getTarget"];
        }
      >();
      for (const agentId of listAgentIds(cfg)) {
        const { matches: agentMatches, getTarget } = sessionIdMatches(agentId);
        const agentSelection = resolveSessionIdMatchSelection(agentMatches, sessionId);
        if (agentSelection.kind === "ambiguous") {
          return invalidSessionRequest(
            `Multiple sessions found for sessionId: ${sessionId} (${agentSelection.sessionKeys.join(", ")})`,
          );
        }
        if (agentSelection.kind === "selected") {
          const entry = agentMatches.find(
            ([matchKey]) => matchKey === agentSelection.sessionKey,
          )?.[1];
          const owner = resolveRequestedSessionAgentId(
            cfg,
            agentSelection.sessionKey,
            agentId,
            "read",
          );
          if (entry && owner.ok) {
            ownerTaggedMatches.set(`${owner.agentId}\0${agentSelection.sessionKey}`, {
              agentId: owner.agentId,
              entry,
              key: agentSelection.sessionKey,
              getTarget,
            });
          }
        }
      }
      if (ownerTaggedMatches.size > 1) {
        return invalidSessionRequest(
          `Multiple sessions found for sessionId: ${sessionId} (${Array.from(ownerTaggedMatches.values(), (match) => `${match.agentId}:${match.key}`).join(", ")})`,
        );
      }
      const ownerTaggedMatch = ownerTaggedMatches.values().next().value;
      if (ownerTaggedMatch) {
        const check = prepareAgentChecks(
          [[ownerTaggedMatch.key, ownerTaggedMatch.entry]],
          ownerTaggedMatch.getTarget,
        )(ownerTaggedMatch.key, ownerTaggedMatch.entry);
        return (
          check ?? {
            ok: true,
            key: ownerTaggedMatch.key,
            agentId: ownerTaggedMatch.agentId,
          }
        );
      }
    }
    const { matches, getTarget } = sessionIdMatches(p.agentId);
    const selection = resolveSessionIdMatchSelection(matches, sessionId);
    if (selection.kind === "none") {
      return noSessionFoundResult(`No session found: ${sessionId}`);
    }
    if (selection.kind === "ambiguous") {
      return invalidSessionRequest(
        `Multiple sessions found for sessionId: ${sessionId} (${selection.sessionKeys.join(", ")})`,
      );
    }
    const selectedEntry = matches.find(([matchKey]) => matchKey === selection.sessionKey)?.[1];
    let selectedAgentId = parseAgentSessionKey(selection.sessionKey)?.agentId ?? p.agentId;
    if (!selectedAgentId) {
      const resolvedOwner = resolveRequestedSessionAgentId(
        cfg,
        selection.sessionKey,
        undefined,
        "read",
      );
      if (!resolvedOwner.ok) {
        return resolvedOwner;
      }
      selectedAgentId = resolvedOwner.agentId;
    }
    const agentCheckSessionId = prepareAgentChecks(matches, getTarget)(
      selection.sessionKey,
      selectedEntry,
    );
    if (agentCheckSessionId) {
      return agentCheckSessionId;
    }
    return { ok: true, key: selection.sessionKey, agentId: selectedAgentId };
  }

  if (hasShortId) {
    if (!SHORT_SESSION_ID_RE.test(rawShortId)) {
      return invalidSessionRequest("shortId must be 8-32 hexadecimal characters");
    }
    const shortId = rawShortId.toLowerCase();
    const prepared = prepare();
    const matchingEntries = filterAndSortSessionEntries({
      ...prepared,
      opts: { ...prepared.opts, archived: "all" },
      entryFilter: (candidateKey, entry, target) => {
        const uuid = parseAgentSessionKey(candidateKey)?.rest.match(SESSION_UUID_SUFFIX_RE)?.[1];
        return Boolean(
          uuid?.toLowerCase().replaceAll("-", "").startsWith(shortId) &&
          (entryFilter?.(candidateKey, entry, target) ?? true),
        );
      },
    });
    const checkAgent = prepareAgentChecks(matchingEntries, prepared.getTarget);
    const matches = matchingEntries.flatMap(([candidateKey, entry]) => {
      const target = prepared.getTarget(candidateKey);
      return target && !checkAgent(candidateKey, entry)
        ? [sessionResolveCandidate(candidateKey, entry, target.agentId)]
        : [];
    });
    const slugHint = normalizeOptionalString(p.slugHint);
    const slugMatches = slugHint
      ? matches.filter((candidate) => controlUiSessionSlug(candidate.displayName) === slugHint)
      : [];
    // A stale display-name hint may narrow a tie, but it must never invalidate the id.
    const narrowed = slugMatches.length > 0 ? slugMatches : matches;
    if (narrowed.length === 0) {
      return noSessionFoundResult(`No session found: ${shortId}`);
    }
    if (narrowed.length > 1) {
      // Bound the ambiguity payload; callers treat a full ten rows as possibly truncated.
      return { ok: true, ambiguous: true, candidates: narrowed.slice(0, 10) };
    }
    const selected = expectDefined(narrowed[0], "short session match at 0");
    return { ok: true, ...selected };
  }

  const parsedLabel = parseSessionLabel(p.label);
  if (!parsedLabel.ok) {
    return invalidSessionRequest(parsedLabel.error);
  }

  const prepared = prepare();
  const candidates = filterAndSortSessionEntries({
    ...prepared,
    entryFilter,
    opts: {
      ...resolveSessionVisibilityFilterOptions(p),
      label: parsedLabel.label,
    },
  });
  // Invalid owners cannot claim a discovery winner or cause a false ambiguity.
  const checkAgent = prepareAgentChecks(candidates, prepared.getTarget);
  const matches = candidates
    .filter(([candidateKey, entry]) => checkAgent(candidateKey, entry) === null)
    .slice(0, 2);
  if (matches.length === 0) {
    return noSessionFoundResult(`No session found with label: ${parsedLabel.label}`);
  }
  if (matches.length > 1) {
    const keys = matches.map(([matchKey]) => matchKey).join(", ");
    return invalidSessionRequest(
      `Multiple sessions found with label: ${parsedLabel.label} (${keys})`,
    );
  }

  const [labelKey, labelEntry] = expectDefined(matches[0], "label session match at 0");
  const agentCheckLabel = prepareAgentChecks(matches, prepared.getTarget)(labelKey, labelEntry);
  if (agentCheckLabel) {
    return agentCheckLabel;
  }
  return {
    ok: true,
    key: labelKey,
    agentId: expectDefined(prepared.getTarget(labelKey), "label session agent").agentId,
  };
}
