import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  resolveMemorySearchStaleness,
  readMemorySearchManagerStatus,
  type MemoryCliSearchParams,
  type MemoryCliSearchResult,
  type MemorySearchResult,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { buildAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { captureMemoryRebuildNotice } from "./memory-rebuild-notice.js";

/** Shared CLI search semantics, independent of transport and terminal rendering. */
export async function searchMemoryForCli(
  params: MemoryCliSearchParams,
): Promise<MemoryCliSearchResult> {
  const { manager, agentId, query, assertCurrent } = params;
  assertCurrent?.();
  let readRebuildWarning: () => string | undefined = () => undefined;
  let results: MemorySearchResult[];
  try {
    readRebuildWarning = captureMemoryRebuildNotice(
      await readMemorySearchManagerStatus(manager, { includeCounts: false }),
    );
    results = await manager.search(query, {
      maxResults: params.maxResults,
      minScore: params.minScore,
      sessionKey: buildAgentSessionKey({
        agentId,
        channel: "cli",
        peer: { kind: "direct", id: "memory-search" },
        dmScope: "per-channel-peer",
      }),
    });
  } catch (error) {
    throw new Error(
      [`Memory search failed: ${formatErrorMessage(error)}`, readRebuildWarning()]
        .filter(Boolean)
        .join(" "),
      { cause: error },
    );
  }
  assertCurrent?.();
  const status = await readMemorySearchManagerStatus(manager, { includeCounts: false });
  const staleness = resolveMemorySearchStaleness(status, agentId);
  const warning = [staleness?.warning, readRebuildWarning()].filter(Boolean).join(" ");
  assertCurrent?.();
  return { results, ...staleness, ...(warning ? { warning } : {}) };
}
