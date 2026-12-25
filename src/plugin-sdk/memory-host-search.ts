import type { MemorySearchManager } from "../../packages/memory-host-sdk/src/host/search-manager.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { MemoryReference } from "../plugins/memory-provider-runtime-types.js";

type ActiveMemorySearchPurpose = "default" | "status";

export type ActiveMemorySearchManagerResult = {
  manager: MemorySearchManager | null;
  error?: string;
};

export async function getActiveMemorySearchManager(params: {
  cfg: OpenClawConfig;
  agentId: string;
  purpose?: ActiveMemorySearchPurpose;
}): Promise<ActiveMemorySearchManagerResult> {
  const runtime = await import("./memory-host-search.runtime.js");
  return await runtime.getActiveMemorySearchManager(params);
}

export async function closeActiveMemorySearchManagers(cfg?: OpenClawConfig): Promise<void> {
  const runtime = await import("./memory-host-search.runtime.js");
  await runtime.closeActiveMemorySearchManagers(cfg);
}

export async function closeActiveMemorySearchManager(params: {
  cfg: OpenClawConfig;
  agentId: string;
}): Promise<void> {
  const runtime = await import("./memory-host-search.runtime.js");
  await runtime.closeActiveMemorySearchManager(params);
}

export type {
  MemoryReference,
  MemoryCitation,
  MemorySearchHit,
  MemoryHealth,
  MemoryStoreFieldName,
  MemoryStoreFieldRequirement,
  MemoryStoreRequest,
  MemoryStoreResult,
} from "../plugins/memory-provider-runtime-types.js";
export type {
  ActiveMemoryProviderResult,
  MemoryCallerAuthority,
  MemoryCallerContext,
} from "../plugins/memory-provider-types.js";

export async function getActiveMemoryProvider(
  params: import("../plugins/memory-provider-types.js").MemoryProviderOpenParams,
): Promise<import("../plugins/memory-provider-types.js").ActiveMemoryProviderResult> {
  const runtime = await import("./memory-host-search.runtime.js");
  return await runtime.getActiveMemoryProvider(params);
}

export async function isActiveMemoryProviderNative(params: {
  cfg: OpenClawConfig;
  agentId: string;
}): Promise<boolean> {
  const runtime = await import("./memory-host-search.runtime.js");
  return runtime.isActiveMemoryProviderNative(params);
}

export type MemoryHistoryPage = Pick<
  import("./memory-core-host-engine-sessions.js").SessionEntryPage,
  "startLine" | "lines" | "lineMap" | "messageTimestampsMs" | "lineProvenance"
>;

export type MemoryHistorySource = {
  reference: MemoryReference;
  conversation?: { sessionKey: string; updatedAt?: number };
  assertUnchanged(): Promise<void>;
  read(onPage: (page: MemoryHistoryPage) => Promise<void>): Promise<{ lineCount: number } | null>;
};

export type MemoryHistoryOpenParams = {
  agentId: string;
  context: import("../plugins/memory-provider-types.js").MemoryCallerContext;
  privateOnly?: boolean;
};

export type MemoryHistoryReader = {
  readonly signal?: AbortSignal;
  assertCurrent(): void;
  close(): void;
  listSources(): Promise<string[]>;
  isEligible(sourcePath: string): Promise<boolean>;
  open(sourcePath: string): Promise<MemoryHistorySource | null>;
};

export async function admitMemoryHistoryImport(params: {
  requestId: string;
  agentIds: string[];
  initialAgentIds?: string[];
  initialPrivateHistoryAgentIds?: string[];
}): Promise<Map<string, string> | undefined> {
  const runtime = await import("../gateway/server-methods/memory-provider.js");
  return runtime.admitMemoryHistoryImport(params);
}

export async function openMemoryHistoryReader(
  params: MemoryHistoryOpenParams,
): Promise<MemoryHistoryReader> {
  const runtime = await import("./memory-host-history.runtime.js");
  return runtime.openMemoryHistoryReader(params);
}

export async function openMemoryHistoryRecovery(
  params: MemoryHistoryOpenParams,
): Promise<Pick<MemoryHistoryReader, "signal" | "assertCurrent" | "close" | "isEligible">> {
  const runtime = await import("./memory-host-history.runtime.js");
  return runtime.openMemoryHistoryRecovery(params);
}
