import { createEffect, createMemo, onCleanup } from "solid-js";
import type { SessionCatalogPullRequestSummary } from "../../../packages/gateway-protocol/src/schema/sessions-catalog.js";
import type { ApplicationGateway } from "../app/gateway.ts";
import { createParkedProjection } from "../lib/reactive/parked-projection.ts";
import { projectSource } from "../lib/reactive/projection.ts";
import {
  summarizeSessionPullRequests,
  sessionPullRequestsForGateway,
} from "../lib/session-pull-requests.ts";
import type { SessionCapability } from "../lib/sessions/index.ts";
import { parseAgentSessionKey, scopedSessionArtifactKey } from "../lib/sessions/session-key.ts";
import {
  sidebarPullRequestAccess,
  type SidebarRecentSession,
} from "./app-sidebar-session-types.ts";

type IndicatorEntry = {
  summary: SessionCatalogPullRequestSummary | undefined;
  worktreeId: string;
  count: number | undefined;
  branchKnown: boolean;
};

export function createSessionPullRequestIndicators(options: {
  getConnected: () => boolean;
  getPresented: () => boolean;
  getRows: () => readonly SidebarRecentSession[];
  getSelectedAgentId: () => string;
  getGateway: () => ApplicationGateway | undefined;
  getSessions: () => SessionCapability | undefined;
}) {
  const rows = createMemo(() => options.getRows().filter((row) => !row.isChild));
  const scope = createMemo(
    () => {
      const gateway = options.getGateway();
      const access = sidebarPullRequestAccess(gateway);
      return gateway && access && options.getConnected()
        ? {
            gateway,
            client: gateway.snapshot.client,
            agentId: options.getSelectedAgentId(),
            sessions: options.getSessions(),
            broad: access === "broad",
          }
        : null;
    },
    {
      equals: (a, b) =>
        a?.gateway === b?.gateway &&
        a?.broad === b?.broad &&
        a?.client === b?.client &&
        a?.agentId === b?.agentId &&
        a?.sessions === b?.sessions,
    },
  );
  const binding = createMemo(() => {
    const current = scope();
    if (!current) {
      return null;
    }
    const store = sessionPullRequestsForGateway(current.gateway);
    const watchOwner = {};
    const scopedKey = (key: string) =>
      scopedSessionArtifactKey(key, parseAgentSessionKey(key)?.agentId ?? current.agentId);
    let visible: readonly SidebarRecentSession[] = [];
    const seen = new Set<string>();
    const reconcileRemoved = () => {
      for (const row of visible) {
        const snapshot = store.get(scopedKey(row.key));
        if (!snapshot && seen.delete(row.key)) {
          const sessions = current.sessions;
          sessions?.setPullRequestSummary(
            row.key,
            undefined,
            sessions.capturePullRequestEpoch(row.key),
          );
        } else if (
          snapshot &&
          (snapshot.status === "ready" ||
            snapshot.pullRequests.length ||
            snapshot.taskPullRequests?.length)
        ) {
          seen.add(row.key);
        }
      }
    };
    const projection = projectSource(store, {
      read: (source) => source,
      subscribe: (source, notify) =>
        source.subscribe(() => {
          reconcileRemoved();
          notify();
        }),
      equality: "revision",
    });
    onCleanup(() => {
      projection.dispose();
      store.unwatch(watchOwner);
    });
    return {
      projection,
      scopedKey,
      watch(next: readonly SidebarRecentSession[]) {
        visible = next;
        const keys = new Set(next.map((row) => row.key));
        for (const key of seen) {
          if (!keys.has(key)) {
            seen.delete(key);
          }
        }
        store.watch(
          watchOwner,
          next.map((row) => scopedKey(row.key)),
          { passive: true },
        );
        reconcileRemoved();
      },
    };
  });
  createEffect(
    () => {
      const current = binding();
      current?.projection.revision();
      return [current, rows()];
    },
    ([current, visible]) => current?.watch(visible),
  );
  const summaries = createMemo<{
    binding: ReturnType<typeof binding>;
    entries: Map<string, IndicatorEntry>;
  }>((previous) => {
    const current = binding();
    const entries = new Map<string, IndicatorEntry>();
    if (current) {
      const store = current.projection.read();
      for (const row of rows()) {
        const snapshot = store.get(current.scopedKey(row.key));
        const prior = previous?.binding === current ? previous.entries.get(row.key) : undefined;
        if (!snapshot) {
          continue;
        }
        if (
          !snapshot.discardPrevious &&
          snapshot.status !== "ready" &&
          snapshot.pullRequests.length === 0 &&
          !snapshot.taskPullRequests?.length
        ) {
          if (prior) {
            entries.set(row.key, prior);
          }
          continue;
        }
        const branchKnown =
          snapshot.discardPrevious ||
          snapshot.branchRead !== false ||
          snapshot.pullRequestCount !== undefined ||
          snapshot.pullRequests.length > 0 ||
          (prior?.worktreeId === (row.worktreeId ?? "") && prior.branchKnown);
        entries.set(row.key, {
          summary: summarizeSessionPullRequests(
            [
              ...snapshot.pullRequests,
              ...(snapshot.taskPullRequests ?? []).flatMap((task) =>
                task.pullRequest ? [task.pullRequest] : [],
              ),
            ],
            prior?.summary,
          ),
          worktreeId: row.worktreeId ?? "",
          branchKnown,
          count:
            !branchKnown && snapshot.pullRequests.length === 0 && !snapshot.taskPullRequestCount
              ? undefined
              : (snapshot.pullRequestCount ??
                Math.max(
                  new Set(
                    [...snapshot.pullRequests, ...(snapshot.taskPullRequests ?? [])].map(
                      (request) => request.url,
                    ),
                  ).size,
                  snapshot.taskPullRequestCount ?? 0,
                )),
        });
      }
    }
    return { binding: current, entries };
  });
  const presentation = createParkedProjection(
    () => ({
      access: sidebarPullRequestAccess(options.getGateway()),
      entries: summaries().entries,
    }),
    options.getPresented,
  );
  return {
    count(sessionKey: string) {
      const current = presentation();
      return current.access ? current.entries.get(sessionKey)?.count : undefined;
    },
    summary(sessionKey: string, worktreeId: string, initial?: SessionCatalogPullRequestSummary) {
      const current = presentation();
      const catalogSummary = current.access === "broad" || !worktreeId ? initial : undefined;
      if (!current.access) {
        return catalogSummary;
      }
      const entry = current.entries.get(sessionKey);
      return entry?.worktreeId === worktreeId
        ? (entry.summary ?? (!entry.branchKnown ? catalogSummary : undefined))
        : catalogSummary;
    },
  };
}

export type SessionPullRequestIndicators = ReturnType<typeof createSessionPullRequestIndicators>;
