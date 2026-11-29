import { randomUUID } from "node:crypto";
import { CHAT_SEND_SESSION_KEY_MAX_LENGTH } from "../../packages/gateway-protocol/src/schema/primitives.js";
import { withAgentRosterFactsBatch } from "../agents/agent-scope-config.js";
import { getRuntimeConfigSnapshotMetadata } from "../config/runtime-snapshot.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type {
  RuntimeSessionFactsResult,
  RuntimeSessionFactsSelection,
  RuntimeSessionFactsSelectionResult,
} from "../plugins/runtime/types-session-facts.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import { readUserProfileVersion } from "../state/user-profile-events.js";
import { readGatewayAccessRevision } from "./gateway-access-revision.js";
import { operatorReadShareKey } from "./methods/read-share-keys.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { withInProcessGatewayRead } from "./server-plugin-in-process-dispatch.js";
import { canTrustedOfficialPluginRequestScopes } from "./server-plugin-subagent-runtime.js";
import { sessionClassificationForRow } from "./session-classification.js";
import {
  prepareFactsRead,
  safeText,
  type SelectedFacts,
  type SelectedPrFacts,
} from "./session-facts-read.js";
import { transientSessionKeys } from "./session-facts-transient.js";
import type { SessionEntrySelection } from "./session-list-filters.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import {
  getSessionRowProjection,
  requireSessionRowProjection,
} from "./session-row-projection-access.js";
import type { SelectionRow } from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { resolveSessionVisibility } from "./session-sharing.js";
import { prepareProjectedSessionList, selectSessionEntries } from "./session-utils-list.js";
import { withGatewaySessionStoreTarget } from "./session-utils-store-lookup.js";
import { findCanonicalStoreMatch } from "./session-utils-store-selection.js";

const SESSION_FACTS_LIMIT = 40;
const selectedPrFacts = new WeakMap<SessionRowProjection, Map<string, SelectedPrFacts>>();
type SelectedRoster = {
  revision: object;
  selected: SessionEntrySelection;
  targets: Map<string, SelectionRow>;
  bySessionId: Map<string, Set<string>>;
};
type ReadScope = {
  token: string;
  visibility: WeakMap<object, boolean>;
  snapshot?: RuntimeSessionFactsSelectionResult;
  roster?: SelectedRoster;
  facts: Map<string, SelectedFacts>;
  dirty: Map<string, object>;
  transient: Set<string>;
};

function createReadScope(token: string): ReadScope {
  return {
    token,
    visibility: new WeakMap(),
    facts: new Map(),
    dirty: new Map(),
    transient: new Set(),
  };
}

const readScopes = new WeakMap<
  object,
  {
    config: object;
    configRevision: number | undefined;
    policy: object | undefined;
    access: number;
    profiles: number;
    scopes: Map<string, ReadScope>;
  }
>();

function trustedScope() {
  const scope = getPluginRuntimeGatewayRequestScope();
  if (!canTrustedOfficialPluginRequestScopes(scope ?? {})) {
    throw new Error("Session facts are only available to bundled or trusted official plugins");
  }
  return scope;
}

function routableSessionKey(
  cfg: Parameters<typeof resolveRequestedSessionAgentId>[0],
  key: string,
) {
  return key.length > CHAT_SEND_SESSION_KEY_MAX_LENGTH
    ? ({ ok: false } as const)
    : resolveRequestedSessionAgentId(cfg, key);
}

/** The published exact-key API retains its bounded acquisition and response contract. */
export async function readTrustedPluginSessionFacts(
  params: { sessionKeys: readonly string[]; confirmAbsence?: boolean },
  resolveGatewayContext?: GatewayContextResolver,
): Promise<RuntimeSessionFactsResult> {
  if (
    !Array.isArray(params.sessionKeys) ||
    params.sessionKeys.length > SESSION_FACTS_LIMIT ||
    params.sessionKeys.some(
      (key) =>
        typeof key !== "string" ||
        !key.trim() ||
        // An absence check may name a saved legacy key that no session can use.
        (!params.confirmAbsence && key.length > CHAT_SEND_SESSION_KEY_MAX_LENGTH),
    )
  ) {
    throw new Error(
      `Session facts require at most 40 nonempty session keys of at most ${CHAT_SEND_SESSION_KEY_MAX_LENGTH} characters`,
    );
  }
  const keys = [...new Set(params.sessionKeys.map((key) => key.trim()))].filter(
    (key) => !isIncognitoSessionKey(key),
  );
  return withInProcessGatewayRead(
    {
      method: "sessions.list",
      scope: trustedScope(),
      resolveGatewayContext,
      callerAuthorityError: "Session facts request ended. Start a new request.",
    },
    async (resolved, assertCurrent) => {
      const projection = requireSessionRowProjection(resolved.context);
      const config = resolved.context.getRuntimeConfig();
      const {
        sessions,
        candidates,
        unroutable,
        cfg: preparedConfig,
      } = await withReadySessionRows(
        projection,
        (cfg) =>
          keys.flatMap((key) => {
            const requested = routableSessionKey(cfg, key);
            return requested.ok ? [{ key, agentId: requested.agentId }] : [];
          }),
        (read) =>
          withAgentRosterFactsBatch(read.state.cfg, () => {
            assertCurrent();
            const facts = prepareFactsRead(resolved, read);
            const unresolved: Array<{ key: string; agentId: string }> = [];
            const unroutableKeys: string[] = [];
            const selected = keys.flatMap((key) => {
              const requested = routableSessionKey(read.state.cfg, key);
              if (!requested.ok) {
                // No session can be stored or read under this key with the current config.
                if (params.confirmAbsence && facts.canConfirmAbsence) {
                  unroutableKeys.push(key);
                }
                return [];
              }
              const query = { key, agentId: requested.agentId };
              const record = read.describe(query);
              if (!record && params.confirmAbsence && facts.canConfirmAbsence) {
                unresolved.push(query);
              }
              return (record && facts.read(record)?.facts) ?? [];
            });
            facts.finish();
            return {
              sessions: selected,
              candidates: unresolved,
              unroutable: unroutableKeys,
              cfg: read.state.cfg,
            };
          }),
      );
      if (unroutable.length && resolved.context.getRuntimeConfig() !== config) {
        throw new Error("Session facts are unavailable; retry the request.");
      }
      const [first, ...relatedKeys] = candidates;
      // A projection miss can also mean an unprepared row. Only the store owner can
      // confirm absence, and a restricted caller must not learn which misses exist.
      const confirmedAbsentSessionKeys = first
        ? await withGatewaySessionStoreTarget(
            { ...first, cfg: preparedConfig, relatedKeys, projection: "list" },
            (target, _membership, assertSourceCurrent, related) => {
              assertSourceCurrent();
              assertCurrent();
              if (resolved.context.getRuntimeConfig() !== config) {
                throw new Error("Session facts are unavailable; retry the request.");
              }
              return [target, ...related].flatMap(({ store, storeKeys }, index) => {
                const entry = findCanonicalStoreMatch(store, storeKeys)?.entry;
                if (!entry) {
                  return [candidates[index]!.key];
                }
                if (!entry.incognito && resolveSessionVisibility(entry) !== "draft") {
                  throw new Error("Session facts are unavailable; retry the request.");
                }
                return [];
              });
            },
          )
        : undefined;
      return {
        sessions,
        ...(sessions.some((row) => row.pullRequestsUnavailable)
          ? { warnings: ["Pull-request state is unavailable for some sessions."] }
          : {}),
        ...(unroutable.length || confirmedAbsentSessionKeys?.length
          ? { confirmedAbsentSessionKeys: [...unroutable, ...(confirmedAbsentSessionKeys ?? [])] }
          : {}),
      };
    },
  );
}

/** Select once through the list owner, retaining the projection through the plugin consumer. */
export async function withTrustedPluginSessionFacts<T>(
  select: RuntimeSessionFactsSelection,
  run: (snapshot: RuntimeSessionFactsSelectionResult) => Promise<T>,
  resolveGatewayContext?: GatewayContextResolver,
): Promise<T> {
  const requestScope = trustedScope();
  return withInProcessGatewayRead(
    {
      method: "sessions.list",
      scope: requestScope,
      resolveGatewayContext,
      callerAuthorityError: "Session facts request ended. Start a new request.",
    },
    async (resolved, assertCurrent) => {
      const { context } = resolved;
      const projection = requireSessionRowProjection(context);
      const callerKey = () => operatorReadShareKey({ client: requestScope?.client ?? null }, {});
      const authorityKey = callerKey();
      const scopeKey = JSON.stringify([authorityKey, select]);
      const config = context.getRuntimeConfig();
      const configRevision = getRuntimeConfigSnapshotMetadata()?.revision;
      const policy = context.getCommittedRuntimeConfig?.();
      const access = readGatewayAccessRevision();
      const profiles = readUserProfileVersion();
      const assertAuthority = () => {
        assertCurrent();
        if (getSessionRowProjection(context) !== projection) {
          throw new Error("Session projection replaced. Retry the request.");
        }
      };
      let authority: ReadScope | undefined;
      if (authorityKey !== null) {
        let entry = readScopes.get(projection);
        if (!entry) {
          projection.onFactsChange((change) => {
            for (const scope of readScopes.get(projection)?.scopes.values() ?? []) {
              if (change.kind === "reset" || !scope.roster) {
                scope.snapshot = undefined;
                scope.dirty.clear();
              } else if (scope.roster.targets.has(change.key)) {
                scope.dirty.set(change.key, {});
              }
            }
          });
        }
        if (
          !entry ||
          entry.config !== config ||
          entry.configRevision !== configRevision ||
          entry.policy !== policy ||
          entry.access !== access ||
          entry.profiles !== profiles
        ) {
          entry = {
            config,
            configRevision,
            policy,
            access,
            profiles,
            scopes: new Map(),
          };
          readScopes.set(projection, entry);
        }
        authority = entry.scopes.get(scopeKey);
        if (!authority) {
          if (entry.scopes.size >= 64) {
            entry.scopes.delete(entry.scopes.keys().next().value!);
          }
          authority = createReadScope(randomUUID());
          entry.scopes.set(scopeKey, authority);
        }
      }
      let prFacts = selectedPrFacts.get(projection);
      if (!prFacts) {
        prFacts = new Map();
        selectedPrFacts.set(projection, prFacts);
        const current = prFacts;
        projection.onSelectionChange((change) => {
          if (change.kind === "row" && !change.row) {
            current.delete(change.key);
          }
        });
      }
      const currentPrFacts = prFacts;
      const cache = authority ?? createReadScope("");
      const snapshot = await projection.withSelectionPreparation(async () => {
        do {
          await projection.prepareSelection({ yieldForCatalog: true });
          await projection.prepareMembership();
          assertAuthority();
        } while (projection.needsSelectionPreparation());
        const previous = cache.snapshot;
        const previousRoster = cache.roster;
        const previousFacts = cache.facts;
        const previousTransient = cache.transient;
        const at = Date.now();
        const projectionState = projection.state;
        const full = !previous;
        let roster = previousRoster;
        if (
          full ||
          !roster ||
          roster.revision !== projectionState.revision ||
          at > (roster.selected.activityExpiresAt ?? Infinity)
        ) {
          const { sessionKeys, titleContains, ...listOptions } = select;
          const opts = {
            ...listOptions,
            ...(titleContains ? { search: titleContains, searchTitlesOnly: true } : {}),
            limit: Number.MAX_SAFE_INTEGER,
          };
          const { prepared, filters, presentation } = prepareProjectedSessionList({
            projection,
            opts,
            candidateKeys: sessionKeys && new Set(sessionKeys),
            context,
            client: resolved.client,
            now: at,
            metadataPrepared: true,
            visibility: authority?.visibility,
          });
          const selectEntries = () =>
            withAgentRosterFactsBatch(prepared.cfg, () => selectSessionEntries(filters));
          // The ordinary list cache has no exact-key dimension. The plugin read scope does.
          const selected = sessionKeys ? selectEntries() : presentation.select(opts, selectEntries);
          const targets = new Map<string, SelectionRow>();
          const bySessionId = new Map<string, Set<string>>();
          for (const [key] of selected.entries) {
            const target = prepared.getTarget(key);
            if (!target) {
              continue;
            }
            targets.set(key, target);
            const aliases = bySessionId.get(target.entry.sessionId) ?? new Set<string>();
            aliases.add(key);
            bySessionId.set(target.entry.sessionId, aliases);
          }
          roster = { revision: projectionState.revision, selected, targets, bySessionId };
        }
        const currentRoster = roster;
        const transient = transientSessionKeys(context, projectionState.rowContext, currentRoster);
        const wanted = new Set([...cache.dirty.keys(), ...previousTransient, ...transient]);
        for (const [key, retained] of currentPrFacts) {
          if (currentRoster.targets.has(key) && retained.retry && retained.retry.at <= at) {
            wanted.add(key);
          }
        }
        if (full || currentRoster !== previousRoster) {
          for (const [key, target] of currentRoster.targets) {
            if (full || previousRoster?.targets.get(key)?.entry !== target.entry) {
              wanted.add(key);
            }
          }
        }
        if (!wanted.size && currentRoster === previousRoster && previous) {
          return previous;
        }
        const observed = new Map<string, object | undefined>(cache.dirty);
        const updates = new Map<string, SelectedFacts | undefined>();
        const missingSessionKeys: string[] = [];
        let complete = true;
        const work = [...wanted].flatMap((key) => {
          const target = currentRoster.targets.get(key);
          return target ? [{ key, target }] : [];
        });
        for (let offset = 0; offset < work.length; offset += SESSION_FACTS_LIMIT) {
          const batch = work.slice(offset, offset + SESSION_FACTS_LIMIT);
          try {
            const batchRows = await withReadySessionRows(
              projection,
              () =>
                batch.map(({ target }) => ({
                  key: target.key,
                  agentId: target.agentId,
                  storePath: target.storeTarget.storePath,
                })),
              (read) =>
                withAgentRosterFactsBatch(read.state.cfg, () => {
                  assertAuthority();
                  const facts = prepareFactsRead(resolved, read, authority, currentPrFacts);
                  const rows = batch.map(({ key, target }) => {
                    const record = read.describe({
                      key: target.key,
                      agentId: target.agentId,
                      storePath: target.storeTarget.storePath,
                    });
                    const current =
                      record?.entry.sessionId === target.entry.sessionId
                        ? facts.read(record)?.selected
                        : undefined;
                    // Live owners may start after the pre-acquisition inventory.
                    if (current?.run === "active") {
                      transient.add(key);
                    }
                    observed.set(key, cache.dirty.get(key));
                    return { key, target, current };
                  });
                  facts.finish();
                  return rows;
                }),
            );
            for (const { key, target, current } of batchRows) {
              updates.set(key, current);
              if (
                !current &&
                !target.entry.incognito &&
                resolveSessionVisibility(target.entry) !== "draft" &&
                !isIncognitoSessionKey(key)
              ) {
                missingSessionKeys.push(key);
                complete = false;
              }
            }
          } catch (error) {
            assertAuthority();
            complete = false;
            const unavailable = String(error).replace(/\s+/g, " ").slice(0, 300);
            for (const { key, target } of batch) {
              const { entry } = target;
              if (
                entry.incognito ||
                resolveSessionVisibility(entry) === "draft" ||
                isIncognitoSessionKey(key)
              ) {
                continue;
              }
              const fallback: SelectedFacts = {
                key,
                sessionId: entry.sessionId,
                agentId: target.agentId,
                label: safeText(entry.label, 240),
                derivedTitle: safeText(entry.autoLabel, 240),
                run: "idle",
                pullRequests: [],
                pullRequestsUnavailable: true,
                archived: entry.archivedAt !== undefined,
                lastActivityAt: entry.lastActivityAt ?? entry.updatedAt ?? 0,
                isMain: sessionClassificationForRow(config, key, target.agentId, entry).isMain,
                unavailable,
              };
              updates.set(key, freezeJsonSnapshot(fallback));
            }
          }
        }
        assertAuthority();
        let retryAt = Infinity;
        for (const [key, retained] of currentPrFacts) {
          if (currentRoster.targets.has(key)) {
            retryAt = Math.min(retryAt, retained.retry?.at ?? Infinity);
          }
        }
        const sameRows =
          previous &&
          currentRoster === previousRoster &&
          [...updates].every(([key, row]) => row === previousFacts.get(key));
        let result = previous;
        let nextFacts = previousFacts;
        if (
          !complete ||
          !sameRows ||
          previous?.retryAt !== (Number.isFinite(retryAt) ? retryAt : undefined)
        ) {
          nextFacts = new Map();
          const sessions: SelectedFacts[] = [];
          for (const [key] of currentRoster.targets) {
            const facts = updates.has(key) ? updates.get(key) : previousFacts.get(key);
            if (!facts) {
              continue;
            }
            nextFacts.set(key, facts);
            sessions.push(facts);
          }
          Object.freeze(sessions);
          Object.freeze(missingSessionKeys);
          result = Object.freeze({
            scope: authority?.token,
            revision: randomUUID(),
            sessions,
            ...(currentRoster.selected.people !== undefined
              ? { people: currentRoster.selected.people }
              : {}),
            ...(currentRoster.selected.activityExpiresAt !== undefined
              ? { activityExpiresAt: currentRoster.selected.activityExpiresAt }
              : {}),
            ...(Number.isFinite(retryAt) ? { retryAt } : {}),
            ...(missingSessionKeys.length ? { missingSessionKeys } : {}),
          });
        }
        // Publications during acquisition remain pending for the next read.
        if (
          complete &&
          authority &&
          cache.snapshot === previous &&
          currentRoster.revision === projection.state.revision
        ) {
          cache.snapshot = result;
          cache.roster = currentRoster;
          cache.facts = nextFacts;
          cache.transient = transient;
          for (const [key, token] of observed) {
            if (cache.dirty.get(key) === token) {
              cache.dirty.delete(key);
            }
          }
        }
        return result!;
      });
      const result = await run(snapshot);
      assertAuthority();
      return result;
    },
  );
}
