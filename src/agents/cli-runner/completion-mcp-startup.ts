import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getCliSessionBinding } from "../../config/sessions/cli-session-binding.js";
import { matchesSessionTranscriptRef } from "../../config/sessions/transcript-store-identity.js";
import type { SessionEntry, SessionSystemPromptReport } from "../../config/sessions/types.js";
import type { AcceptedSessionSpawn } from "../accepted-session-spawn.js";
import type { TrustedSubagentCompletionHandoff } from "../subagents/announce/subagent-announce-handoff.js";
import { resolveSubagentChildAuthority } from "../subagents/registry/subagent-child-owner-match.js";
import {
  getSubagentChildSessionCandidates,
  subagentRuns,
} from "../subagents/registry/subagent-registry-memory.js";
import type { SubagentRunRecord } from "../subagents/registry/subagent-registry.types.js";
import {
  getSubagentRunRuntimeKey,
  latestSubagentRun,
} from "../subagents/registry/subagent-run-generation.js";
import type { CliMcpStartup, PreparedCliRunContext } from "./types.js";

const byChild = new WeakMap<object, CliMcpStartup & { toolsAllow: string[] }>();

// Bind the advertised names to their native session, not just the latest report at this session key.
export function cliMcpCatalogDigest(
  nativeId: string | undefined,
  { sessionId, sessionKey, provider, model, tools }: SessionSystemPromptReport,
) {
  const names = tools.entries.map(({ name }) => name);
  return sha256Hex(JSON.stringify([nativeId, sessionId, sessionKey, provider, model, names]));
}

export function captureCliMcpStartup(
  ctx: PreparedCliRunContext,
  tools: unknown,
  sessionId?: string,
) {
  const { cliMcpCatalog, systemPromptReport: report } = ctx;
  if (
    !sessionId ||
    !cliMcpCatalog ||
    ctx.executionTarget.kind !== "process" ||
    ctx.params.cliToolAvailability?.native.length ||
    ctx.params.cliToolAvailability?.discovery?.length ||
    !Array.isArray(tools)
  ) {
    return undefined;
  }
  const names = new Set(report.tools.entries.map(({ name }) => `mcp__openclaw__${name}`));
  if (
    !tools.length ||
    tools.length !== names.size ||
    !tools.every((name) => typeof name === "string" && names.delete(name))
  ) {
    return undefined;
  }
  const stamp = {
    digest: cliMcpCatalogDigest(sessionId, report),
    ...cliMcpCatalog,
    implicit: ctx.params.cliMcpStartup?.implicit ?? ctx.params.cliToolAvailability === undefined,
  };
  return (spawn: AcceptedSessionSpawn) => {
    const child = subagentRuns.get(spawn.runId);
    if (
      child?.completionTarget === "parent" &&
      child.childSessionKey === spawn.childSessionKey &&
      child.requesterSessionKey === report.sessionKey
    ) {
      byChild.set(getSubagentRunRuntimeKey(child), stamp);
    }
  };
}

/** Only a committed continuation of the original child task inherits its startup observation. */
export function adoptCliMcpStartup(
  previous: SubagentRunRecord,
  next: SubagentRunRecord,
  admitted: SubagentRunRecord["childSessionIdentity"],
) {
  const key = getSubagentRunRuntimeKey(previous);
  const stamp = byChild.get(key);
  if (
    stamp &&
    admitted &&
    resolveSubagentChildAuthority(previous, admitted).status === "verified"
  ) {
    byChild.delete(key);
    byChild.set(getSubagentRunRuntimeKey(next), stamp);
  }
}

export function readCliMcpReplay(
  handoff: TrustedSubagentCompletionHandoff,
  entry: SessionEntry | undefined,
  backend: string,
) {
  const report = entry?.systemPromptReport;
  const modelProvider = normalizeOptionalString(entry?.modelProvider) ?? backend;
  if (
    !handoff.sourceSessionId ||
    report?.source !== "run" ||
    !matchesSessionTranscriptRef(report, handoff.targetSessionKey, handoff.targetSessionId) ||
    normalizeOptionalString(report.provider) !== modelProvider
  ) {
    return undefined;
  }
  const child = latestSubagentRun(getSubagentChildSessionCandidates(handoff.sourceSessionKey));
  const stamp =
    child &&
    matchesSessionTranscriptRef(
      { sessionKey: child.childSessionKey, sessionId: child.childSessionIdentity?.sessionId },
      handoff.sourceSessionKey,
      handoff.sourceSessionId,
    )
      ? byChild.get(getSubagentRunRuntimeKey(child))
      : undefined;
  return stamp &&
    cliMcpCatalogDigest(getCliSessionBinding(entry, backend)?.sessionId, report) === stamp.digest
    ? {
        cliMcpStartup: stamp,
        cliToolAvailability: { native: [], openClaw: stamp.toolsAllow },
      }
    : undefined;
}
