import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type {
  RuntimeSessionFacts,
  RuntimeSessionFactsSelectionResult,
} from "../plugins/runtime/types-session-facts.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { freezeTrustedJsonSnapshot } from "../shared/immutable-data.js";
import { stripMarkdown } from "../shared/text/strip-markdown.js";
import type { ControlUiSessionPullRequestSnapshot } from "./control-ui-contract.js";
import {
  resolveProjectedControlUiSessionPrTarget,
  type ControlUiSessionPrTarget,
} from "./control-ui-session-pr-read.js";
import { createVisibleActiveSessionRunProjector } from "./server-methods/session-active-runs.js";
import type { ResolvedInProcessGatewayDispatch } from "./server-plugin-in-process-dispatch.types.js";
import { resolveTelegramSessionGroup } from "./session-channel-group.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "./session-request-agent.js";
import {
  toProjectedSessionSharingTarget,
  type SessionRowReadView,
} from "./session-row-prepared-read.js";
import type { MaterializedRow } from "./session-row-projection-record.js";
import { prepareProjectedSessionSharing, resolveSessionVisibility } from "./session-sharing.js";
import { projectGatewaySessionRunState } from "./session-utils-display.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

const SESSION_FACTS_PR_LOAD_LIMIT = 8;
const PR_DEFERRED_RETRY_MS = 2_000;
const PR_RETRY_MS = 60_000;
const PR_RETRY_MAX_MS = 15 * 60_000;
export type SelectedFacts = RuntimeSessionFactsSelectionResult["sessions"][number];
export type SelectedPrFacts = {
  generation: MaterializedRow["generation"];
  databaseFactsRevision: number;
  owner: ResolvedInProcessGatewayDispatch["context"]["controlUiSessionPullRequests"];
  facts: RuntimeSessionFacts;
  selected: SelectedFacts;
  retry?: { at: number; delayMs: number };
};
const rowFacts = new WeakMap<
  GatewaySessionRow,
  {
    owner: ResolvedInProcessGatewayDispatch["context"]["controlUiSessionPullRequests"];
    prs: ControlUiSessionPullRequestSnapshot | undefined;
    facts: RuntimeSessionFacts;
    selected: SelectedFacts;
    preview: string | undefined;
    run: RuntimeSessionFacts["run"];
  }
>();

export function safeText(value: string | undefined, limit: number): string | undefined {
  return value ? truncateUtf16Safe(value, limit) : undefined;
}

function projectPullRequests(
  pullRequests: ReadonlyArray<RuntimeSessionFacts["pullRequests"][number]>,
) {
  return pullRequests.map(({ number, state, url, title }) => ({
    number,
    state,
    ...(url ? { url } : {}),
    ...(title ? { title: safeText(title, 120) } : {}),
  }));
}

export function prepareFactsRead(
  resolved: ResolvedInProcessGatewayDispatch,
  read: SessionRowReadView,
  authority?: { visibility: WeakMap<object, boolean> },
  prFacts?: Map<string, SelectedPrFacts>,
) {
  const now = Date.now();
  const { cfg, policyConfig, rowContext } = read.state;
  const sharing = prepareProjectedSessionSharing({
    cfg: policyConfig,
    client: resolved.client,
    isMember: (target, identityId) =>
      read
        .readMembership({
          agentId: target.agentId,
          key: target.storeKey,
          storePath: target.storePath,
        })
        ?.has(identityId) ?? false,
  });
  const active = createVisibleActiveSessionRunProjector(
    rowContext.projectedAgentRuns,
    undefined,
    resolved.context.resolveGatewayContext,
    read.physicalPaths,
  );
  const currentRows = { ...rowContext, subagentRuns: rowContext.subagentRuns.atTime(now) };
  const prOwner = resolved.context.controlUiSessionPullRequests;
  let prLoads = 0;
  const admitPrLoad = () => prLoads++ < SESSION_FACTS_PR_LOAD_LIMIT;
  const prRetries: Array<{
    target: ControlUiSessionPrTarget;
    entry?: SelectedPrFacts;
    previousDelayMs: number;
  }> = [];
  return {
    canConfirmAbsence: sharing.entryFilter === undefined,
    read(record: MaterializedRow) {
      if (
        record.entry.incognito ||
        resolveSessionVisibility(record.entry) === "draft" ||
        isIncognitoSessionKey(record.key)
      ) {
        return undefined;
      }
      const visibilityCache =
        sharing.sessionCap === "invited" || resolveTelegramSessionGroup(record.key, record.entry)
          ? undefined
          : authority?.visibility;
      let visible = visibilityCache?.get(record.entry);
      if (visible === undefined) {
        visible = sharing.canReadTarget(toProjectedSessionSharingTarget(record));
        visibilityCache?.set(record.entry, visible);
      }
      if (!visible) {
        return undefined;
      }
      const row = record.materialized.row;
      const live = active({
        storePath: record.storeTarget.storePath,
        requestedKey: record.key,
        canonicalKey: record.key,
        sessionId: record.entry.sessionId,
        agentId: record.agentId,
        defaultAgentId: tryResolveSessionCompatibilityOwnerAgentId(cfg, record.key),
      });
      const temporal = projectGatewaySessionRunState({
        key: record.key,
        entry: record.entry,
        now,
        rowContext: currentRows,
      }).fields;
      const status = live.active ? (live.status ?? "running") : temporal.status;
      const run: RuntimeSessionFacts["run"] =
        live.active || status === "queued"
          ? "active"
          : status === "failed" ||
              status === "killed" ||
              status === "timeout" ||
              temporal.lastRunError
            ? "failed"
            : "idle";
      const prEligible = Boolean(row.worktree?.id || row.repositoryWorkspaceId);
      if (!prEligible) {
        prFacts?.delete(record.key);
      }
      const unavailableCheckout =
        !row.repositoryWorkspaceId &&
        row.worktreeState !== undefined &&
        row.worktreeState !== "ready";
      const target =
        prEligible && !unavailableCheckout
          ? resolveProjectedControlUiSessionPrTarget(read.state.cfg, record)
          : undefined;
      const cachedPrs = target ? prOwner?.readPrepared(target, () => false) : undefined;
      const retained = prFacts?.get(record.key);
      const previous =
        retained &&
        retained.owner === prOwner &&
        retained.generation === record.generation &&
        retained.facts.sessionId === record.entry.sessionId &&
        retained.facts.lifecycleRevision === record.entry.lifecycleRevision
          ? retained
          : undefined;
      const retryDue =
        !previous?.retry ||
        previous.retry.at <= now ||
        previous.databaseFactsRevision !== record.databaseFactsRevision ||
        previous.facts.run !== run;
      let prLoadDeferred = false;
      const admitSelectedLoad = () => {
        if (!retryDue) {
          return false;
        }
        if (admitPrLoad()) {
          return true;
        }
        prLoadDeferred = true;
        return false;
      };
      const prs =
        cachedPrs ??
        (target
          ? prOwner?.readPrepared(target, prFacts ? admitSelectedLoad : admitPrLoad)
          : undefined);
      const prUnavailable = prEligible && (!prs || prs.status !== "ready" || prs.rateLimited);
      let retrySlot: (typeof prRetries)[number] | undefined;
      if (target && cachedPrs && prUnavailable && (!prFacts || retryDue)) {
        retrySlot = { target, previousDelayMs: previous?.retry?.delayMs ?? 0 };
        prRetries.push(retrySlot);
      }
      const previousFacts = rowFacts.get(row);
      const cached =
        previousFacts &&
        previousFacts.preview === row.lastMessagePreview &&
        previousFacts.run === run &&
        previousFacts.owner === prOwner &&
        previousFacts.prs === prs
          ? previousFacts
          : undefined;
      if (cached && (!prFacts || !prEligible)) {
        return cached;
      }
      const digest = row.observerDigest ? record.entry.observerDigest : undefined;
      const facts: RuntimeSessionFacts =
        cached?.facts ??
        freezeTrustedJsonSnapshot({
          key: record.key,
          sessionId: record.entry.sessionId,
          ...(record.entry.lifecycleRevision
            ? { lifecycleRevision: record.entry.lifecycleRevision }
            : {}),
          agentId: record.agentId,
          label: safeText(row.label ?? row.displayName, 240),
          derivedTitle: safeText(row.derivedTitle, 240),
          lastMessagePreview: safeText(
            row.lastMessagePreview
              ? stripMarkdown(row.lastMessagePreview, { linkStyle: "label", stripHtml: true })
                  .replace(/\s+/gu, " ")
                  .trim()
              : undefined,
            400,
          ),
          run,
          ...(digest
            ? {
                observerDigest: {
                  health: digest.health,
                  headline: safeText(digest.headline, 120) ?? "",
                  assessment: safeText(digest.assessment, 320),
                  revision: digest.revision,
                },
              }
            : {}),
          pullRequests: projectPullRequests(prs?.pullRequests ?? []),
          ...(prUnavailable ? { pullRequestsUnavailable: true } : {}),
          ...(prs?.rateLimited || prs?.status === "rate-limited"
            ? { pullRequestsRateLimited: true }
            : {}),
          archived: row.archived === true,
          lastActivityAt: row.lastActivityAt ?? row.updatedAt ?? 0,
        });
      const result = cached ?? {
        owner: prOwner,
        prs,
        facts,
        selected: Object.freeze({ ...facts, isMain: row.isMain }),
        preview: row.lastMessagePreview,
        run,
      };
      if (!cached) {
        rowFacts.set(row, result);
      }
      if (prFacts && prEligible) {
        const stale =
          prUnavailable &&
          previous &&
          (previous.selected.pullRequestsStale ||
            (!previous.facts.pullRequestsUnavailable && !previous.facts.pullRequestsRateLimited));
        const delayMs = previous?.retry?.delayMs
          ? Math.min(previous.retry.delayMs * 2, PR_RETRY_MAX_MS)
          : PR_RETRY_MS;
        const retry =
          prUnavailable && !unavailableCheckout
            ? prLoadDeferred
              ? { at: now + PR_DEFERRED_RETRY_MS, delayMs: previous?.retry?.delayMs ?? 0 }
              : previous?.retry && previous.retry.at > now
                ? previous.retry
                : { at: now + delayMs, delayMs }
            : undefined;
        const selected = !stale
          ? result.selected
          : previous.facts === facts && previous.selected.pullRequestsStale
            ? previous.selected
            : Object.freeze({
                ...facts,
                isMain: row.isMain,
                pullRequests: previous.selected.pullRequests,
                pullRequestsStale: true as const,
              });
        const entry: SelectedPrFacts = {
          generation: record.generation,
          databaseFactsRevision: record.databaseFactsRevision,
          owner: prOwner,
          facts,
          selected,
          retry,
        };
        if (retrySlot) {
          retrySlot.entry = entry;
        }
        prFacts.set(record.key, entry);
        return { ...result, selected };
      }
      return result;
    },
    finish() {
      for (const { target, entry, previousDelayMs } of prRetries) {
        let deferred = false;
        prOwner?.readPrepared(target, () => {
          if (admitPrLoad()) {
            return true;
          }
          deferred = true;
          return false;
        });
        if (deferred && entry) {
          entry.retry = { at: now + PR_DEFERRED_RETRY_MS, delayMs: previousDelayMs };
        }
      }
    },
  };
}
