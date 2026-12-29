import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { getRuntimeConfig } from "../../../config/config.js";
import type { InternalSessionEntry as SessionEntry } from "../../../config/sessions.js";
import {
  readSessionEntryReadOnlyInWorker,
  withSessionEntryReadOnlyInWorker,
} from "../../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isIncognitoSessionKey } from "../../../routing/session-key.js";
import type { AgentRunTerminalReplySnapshot } from "../../agent-run-terminal-reply.types.js";
import { withSubagentSessionSource } from "../spawn/subagent-session-source.js";
import type { SubagentRunOutcome } from "../subagent-run-outcome.types.js";
import { resolveSubagentChildSessionOwner } from "./subagent-child-session-owner.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_ERROR,
  SUBAGENT_ENDED_REASON_KILLED,
  type SubagentLifecycleEndedReason,
} from "./subagent-lifecycle-events.js";

export type SubagentSessionCompletion = {
  startedAt?: number;
  endedAt: number;
  outcome: SubagentRunOutcome;
  reason: SubagentLifecycleEndedReason;
  terminalReply?: AgentRunTerminalReplySnapshot;
};

export function isIndependentSessionOwnedByAnotherRun(
  entry: Pick<SessionEntry, "createdIndependently" | "lifecycleRunId" | "lastRunId"> | undefined,
  runId: string,
): boolean {
  const owner = entry?.lifecycleRunId ?? entry?.lastRunId;
  return entry?.createdIndependently === true && owner !== undefined && owner !== runId;
}

function terminalSessionTimestamp(sessionEntry: SessionEntry | undefined): number | undefined {
  return asFiniteNumber(sessionEntry?.endedAt) ?? asFiniteNumber(sessionEntry?.updatedAt);
}

function isFreshForRun(
  sessionEntry: SessionEntry | undefined,
  notBeforeMs: number | undefined,
): boolean {
  if (notBeforeMs === undefined) {
    return true;
  }
  const terminalAt = terminalSessionTimestamp(sessionEntry);
  return terminalAt !== undefined && terminalAt >= notBeforeMs;
}

function freshSessionStartedAt(
  sessionEntry: SessionEntry | undefined,
  notBeforeMs: number | undefined,
): number | undefined {
  const startedAt = asFiniteNumber(sessionEntry?.startedAt);
  if (startedAt === undefined) {
    return undefined;
  }
  return notBeforeMs === undefined || startedAt >= notBeforeMs ? startedAt : undefined;
}

export async function loadSubagentSessionEntry(params: {
  childSessionKey: string;
  childAgentId?: string;
  cfg?: OpenClawConfig;
  assertCurrent?: () => void;
}): Promise<SessionEntry | undefined> {
  const key = params.childSessionKey.trim();
  if (!key) {
    return undefined;
  }
  const cfg = params.cfg ?? getRuntimeConfig();
  const { agentId, storePath } = resolveSubagentChildSessionOwner(params, cfg);
  if (isIncognitoSessionKey(key)) {
    return withSubagentSessionEntry({ ...params, cfg }, (entry) => entry);
  }
  return readSessionEntryReadOnlyInWorker(
    { agentId, storePath, sessionKey: key, projection: "list" },
    params.assertCurrent,
  );
}

export function resolveCompletionFromSessionEntry(
  sessionEntry: SessionEntry | undefined,
  fallbackEndedAt: number,
  opts?: { notBeforeMs?: number },
): SubagentSessionCompletion | null {
  const status = sessionEntry?.status;
  if (status === "interrupted" || !isFreshForRun(sessionEntry, opts?.notBeforeMs)) {
    return null;
  }
  let outcome: SubagentRunOutcome;
  let reason: SubagentLifecycleEndedReason = SUBAGENT_ENDED_REASON_COMPLETE;
  switch (status) {
    case "failed":
      outcome = {
        status: "error",
        error: sessionEntry?.lastRunError || "session completed before registry settled",
      };
      reason = SUBAGENT_ENDED_REASON_ERROR;
      break;
    case "killed":
      outcome = { status: "error", error: "subagent run terminated" };
      reason = SUBAGENT_ENDED_REASON_KILLED;
      break;
    case "timeout":
      outcome = { status: "timeout", error: sessionEntry?.lastRunError };
      break;
    default:
      if (status !== "done" && typeof sessionEntry?.endedAt !== "number") {
        return null;
      }
      outcome = { status: "ok" };
  }
  return {
    startedAt: freshSessionStartedAt(sessionEntry, opts?.notBeforeMs),
    endedAt: terminalSessionTimestamp(sessionEntry) ?? fallbackEndedAt,
    outcome,
    reason,
  };
}

export async function resolveSubagentSessionCompletion(params: {
  runId: string;
  childSessionKey: string;
  childAgentId?: string;
  fallbackEndedAt: number;
  notBeforeMs?: number;
  cfg?: OpenClawConfig;
  assertCurrent?: () => void;
}): Promise<SubagentSessionCompletion | null> {
  return withSubagentSessionEntry(params, (entry) =>
    isIndependentSessionOwnedByAnotherRun(entry, params.runId)
      ? null
      : resolveCompletionFromSessionEntry(entry, params.fallbackEndedAt, {
          notBeforeMs: params.notBeforeMs,
        }),
  );
}

export async function withSubagentSessionEntry<T>(
  params: {
    childSessionKey: string;
    childAgentId?: string;
    cfg?: OpenClawConfig;
    assertCurrent?: () => void;
  },
  consume: (entry: SessionEntry | undefined) => T | Promise<T>,
): Promise<T> {
  const cfg = params.cfg ?? getRuntimeConfig();
  const { agentId, storePath } = resolveSubagentChildSessionOwner(params, cfg);
  return withSubagentSessionSource(
    { agentId, storePath, sessionKey: params.childSessionKey, assertCurrent: params.assertCurrent },
    async (source) => {
      if (source) {
        return consume(source.actor.snapshot(source.authority)?.entry);
      }
      if (isIncognitoSessionKey(params.childSessionKey)) {
        return consume(undefined);
      }
      return withSessionEntryReadOnlyInWorker(
        { agentId, storePath, sessionKey: params.childSessionKey, projection: "list" },
        () => params.assertCurrent?.(),
        async (result) => {
          if (!result.ok) {
            throw result.error;
          }
          return consume(result.value);
        },
      );
    },
  );
}

export async function resolveSubagentSessionStartedAt(params: {
  runId: string;
  childSessionKey: string;
  childAgentId?: string;
  notBeforeMs?: number;
  cfg?: OpenClawConfig;
  assertCurrent?: () => void;
}): Promise<number | undefined> {
  return withSubagentSessionEntry(params, (entry) =>
    !isIndependentSessionOwnedByAnotherRun(entry, params.runId) &&
    isFreshForRun(entry, params.notBeforeMs)
      ? freshSessionStartedAt(entry, params.notBeforeMs)
      : undefined,
  );
}
