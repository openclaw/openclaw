import type { SessionsDescribeParams } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import {
  areUiSessionKeysEquivalent,
  normalizeAgentId,
  parseAgentSessionKey,
} from "./session-key.ts";
import {
  parseSessionChangedEvent,
  reconcileParsedSessionChangedRow,
  sessionChangedSnapshots,
} from "./session-row-reconcile.ts";
import type {
  SessionConnectionOwner,
  SessionConnectionScope,
  SessionRequestClient,
} from "./session-types.ts";

type Params = SessionsDescribeParams;
type Result = {
  session?: GatewaySessionRow | null;
  participantMessageCounts?: Record<string, number>;
};
type Read = {
  params: Params;
  scope: SessionConnectionScope;
  promise: Promise<Result>;
  result?: Result;
  issuedRow?: GatewaySessionRow;
  reusable: boolean;
};

const MAX_DESCRIBED_SESSIONS = 128;

function sampleRuntime(result: Result, previous?: GatewaySessionRow | null): Result {
  const session = result.session;
  if (session?.runtimeMs === undefined) {
    return result;
  }
  const sameSample =
    previous &&
    session.runtimeMs === previous.runtimeMs &&
    session.status === previous.status &&
    session.hasActiveRun === previous.hasActiveRun &&
    session.lastRunId === previous.lastRunId &&
    session.activeRunIds?.length === previous.activeRunIds?.length &&
    (session.activeRunIds?.every((runId, index) => runId === previous.activeRunIds?.[index]) ??
      true);
  return {
    ...result,
    session: {
      ...session,
      runtimeSampledAt: sameSample ? (previous.runtimeSampledAt ?? Date.now()) : Date.now(),
    },
  };
}

export function createSessionDescribeReads(host: {
  connection: SessionConnectionOwner;
  onIssue: (request: Promise<unknown>) => void;
  canReuse: () => boolean;
  currentRow: (params: Params) => GatewaySessionRow | undefined;
}) {
  const reads = new Map<string, Read>();
  const trim = () => {
    for (const [key, read] of reads) {
      if (reads.size <= MAX_DESCRIBED_SESSIONS) {
        break;
      }
      if (read.result) {
        reads.delete(key);
      }
    }
  };
  const current = (read: Read) => {
    if (!host.connection.isCurrent(read.scope)) {
      return false;
    }
    const held = host.currentRow(read.params);
    const described = read.result ? read.result.session : read.issuedRow;
    return (
      !held ||
      Boolean(
        described &&
        held.sessionId === described.sessionId &&
        (held.updatedAt ?? 0) <= (described.updatedAt ?? 0),
      )
    );
  };
  const describe = (
    params: Params,
    options: { refresh?: boolean; timeoutMs?: number; client?: SessionRequestClient } = {},
  ): Promise<Result> => {
    const scope = host.connection.capture();
    const requestOptions: [] | [{ timeoutMs: number }] =
      options.timeoutMs === undefined ? [] : [{ timeoutMs: options.timeoutMs }];
    if (!scope || (options.client && options.client !== scope.client)) {
      if (options.refresh && options.client) {
        return options.client.request<Result>("sessions.describe", params, ...requestOptions);
      }
      return Promise.reject(new Error("gateway not connected"));
    }
    const impliedAgentId = parseAgentSessionKey(params.key)?.agentId;
    const key = JSON.stringify([
      params.key,
      impliedAgentId && normalizeAgentId(impliedAgentId) === normalizeAgentId(params.agentId)
        ? undefined
        : params.agentId,
      params.includeDerivedTitles,
      params.includeLastMessage,
      options.timeoutMs,
    ]);
    const read = reads.get(key);
    if (read && current(read) && !options.refresh && (!read.result || host.canReuse())) {
      return read.result ? Promise.resolve(read.result) : read.promise;
    }
    reads.delete(key);
    const request = scope.client.request<Result>("sessions.describe", params, ...requestOptions);
    const pending: Read = {
      params,
      scope,
      promise: request,
      issuedRow: host.currentRow(params),
      reusable: host.canReuse(),
    };
    pending.promise = request.then(
      (response) => {
        const result = sampleRuntime(response);
        if (reads.get(key) === pending && host.connection.isCurrent(scope)) {
          pending.result = result;
          if (!pending.reusable || !host.canReuse() || !current(pending)) {
            reads.delete(key);
          }
          trim();
        }
        return result;
      },
      (error: unknown) => {
        if (reads.get(key) === pending) {
          reads.delete(key);
        }
        throw error;
      },
    );
    host.onIssue(pending.promise);
    reads.set(key, pending);
    trim();
    return pending.promise;
  };

  return {
    describe,
    clear: () => reads.clear(),
    withdraw(
      matches: (row: Pick<GatewaySessionRow, "key" | "agentId">, agentId?: string) => boolean,
      sessionId?: string,
    ) {
      for (const [key, read] of reads) {
        const row = read.result?.session ?? read.issuedRow;
        if (
          (sessionId && row && row.sessionId !== sessionId) ||
          !matches(row ?? read.params, read.params.agentId)
        ) {
          continue;
        }
        if (read.result) {
          read.result = { session: null };
        } else {
          reads.delete(key);
        }
      }
    },
    invalidateEvent(payload: unknown) {
      if (reads.size === 0) {
        return;
      }
      const primary = parseSessionChangedEvent(payload);
      if (!primary || !Array.isArray(primary[1].ancestorSessions)) {
        reads.clear();
        return;
      }
      const targets = sessionChangedSnapshots(payload, "skip-refs").flatMap((snapshot) => {
        const target = snapshot === payload ? primary : parseSessionChangedEvent(snapshot);
        return target && !target[0].isAncestorReference ? [target] : [];
      });
      if (!targets.length) {
        reads.clear();
        return;
      }
      for (const [key, read] of reads) {
        const target = targets.find(([info]) => {
          if (!areUiSessionKeysEquivalent(info.key, read.params.key)) {
            return false;
          }
          const agentId = parseAgentSessionKey(read.params.key)?.agentId ?? read.params.agentId;
          const targetAgentId = info.agentId ?? parseAgentSessionKey(info.key)?.agentId;
          return (
            !agentId ||
            !targetAgentId ||
            normalizeAgentId(targetAgentId) === normalizeAgentId(agentId)
          );
        });
        if (!target) {
          continue;
        }
        const previous = read.result?.session;
        const next =
          previous &&
          target[1].session &&
          target[0].sessionId === previous.sessionId &&
          !target[2].rowMode
            ? reconcileParsedSessionChangedRow(previous, target, { archivedFilter: "all" })
                .admittedRow
            : undefined;
        if (next) {
          if (!read.params.includeDerivedTitles || target[2].derivedTitle === undefined) {
            delete next.derivedTitle;
          }
          if (!read.params.includeLastMessage || target[2].lastMessagePreview === undefined) {
            delete next.lastMessagePreview;
          }
          if (!read.params.includeLastMessage || target[2].lastAssistantMessage === undefined) {
            delete next.lastAssistantMessage;
          }
          read.result = sampleRuntime({ session: next }, previous);
        } else {
          reads.delete(key);
        }
      }
    },
  };
}
