import { createHash } from "node:crypto";
import type {
  SessionCatalogHost,
  SessionCatalogLocator,
  SessionCatalogRouteMethods,
  SessionCatalogSourceProfileRelation,
  SessionCatalogShareRoute,
  SessionsCatalogArchiveParams,
  SessionsCatalogContinueParams,
  SessionsCatalogReadParams,
  SessionsCatalogReadResult,
} from "../../packages/gateway-protocol/src/schema/sessions-catalog.js";
import type { TerminalUploadPathStyle } from "../../packages/gateway-protocol/src/schema/terminal.js";
import { listAgentIds, resolveSessionAgentIds } from "../agents/agent-scope.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import type { PluginRuntime } from "./runtime/types.js";
import { readSessionCatalogAdoptedEntries } from "./session-catalog-source-scope.js";
import type {
  SessionUpstreamJsonValue,
  SessionUpstreamKind,
} from "./session-catalog-upstream.types.js";

export type {
  SessionUpstreamJsonValue,
  SessionUpstreamKind,
} from "./session-catalog-upstream.types.js";

export type SessionCatalogListProviderParams = {
  profileRelation?: SessionCatalogSourceProfileRelation;
  agentId?: string;
  allowProcessHomeFallback?: boolean;
  search?: string;
  exportSource?: Pick<SessionCatalogLocator, "hostId" | "threadId" | "sourceHomeId">;
  limitPerHost?: number;
  hostIds?: string[];
  cursors?: Record<string, string>;
  sessionEntries?: SessionCatalogEntrySnapshot;
  listNodes?: () => ReturnType<PluginRuntime["nodes"]["list"]>;
  onHost?: (host: SessionCatalogHost) => void;
  allowPartialResults?: boolean;
  waitUntil?: (completion: Promise<void>) => void;
  signal?: AbortSignal;
};
export type SessionCatalogReadProviderParams = Omit<
  SessionsCatalogReadParams,
  "catalogId" | "profileRelation"
> & {
  profileRelation?: SessionCatalogSourceProfileRelation;
  agentId?: string;
  allowProcessHomeFallback?: boolean;
};
export type SessionCatalogContinueProviderParams = Omit<
  SessionsCatalogContinueParams,
  "catalogId"
> & {
  agentId?: string;
  allowProcessHomeFallback?: boolean;
  clientScopes?: readonly string[];
  assertCurrent?: () => void;
};
export type SessionCatalogArchiveProviderParams = Omit<
  SessionsCatalogArchiveParams,
  "catalogId"
> & {
  agentId?: string;
  allowProcessHomeFallback?: boolean;
};

export type SessionCatalogStartTerminalProviderParams = {
  allowProcessHomeFallback?: boolean;
  agentId: string;
  cwd: string;
  initialMessage?: string;
  nodeId?: string;
  hostId?: string;
};

export type SessionCatalogTerminalPlan =
  | {
      kind: "local";
      argv: string[];
      cwd?: string;
      title?: string;
      env?: Record<string, string>;
      pathEnv?: string;
    }
  | {
      kind: "node";
      nodeId: string;
      command: string;
      paramsJSON: string;
      cwd?: string;
      title?: string;
      uploadPathStyle?: TerminalUploadPathStyle;
    };

export type SessionCatalogCreateTarget = {
  model: string;
  agentRuntime: string;
};

export interface SessionCatalogEntrySummary {
  sessionKey: string;
  entry: SessionEntry;
}

export type SessionCatalogEntrySnapshot = {
  revision?: object;
  entriesForAgent: (agentId: string) => readonly SessionCatalogEntrySummary[];
  entriesForCatalog?: () => SessionCatalogAgentEntry[];
};

type SessionCatalogAgentEntry = SessionCatalogEntrySummary & { agentId: string };

export type SessionUpstreamProbe = {
  sessionKey: string;
  agentId: string;
  threadId: string;
  hostId: string;
  upstreamKind: SessionUpstreamKind;
  upstreamRef: SessionUpstreamJsonValue;
  marker: SessionUpstreamJsonValue | null;
  ownRecentUserTexts: string[];
};

export function normalizeUserText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function isExternalUserText(probe: SessionUpstreamProbe, text: string | undefined): boolean {
  const normalized = text === undefined ? "" : normalizeUserText(text);
  return !probe.ownRecentUserTexts.includes(normalized);
}

export type SessionUpstreamActivity =
  | {
      kind: "activity";
      sessionKey: string;
      humanTurns: number;
      nextMarker: SessionUpstreamJsonValue;
      occurredAt?: number;
      dedupeId?: string;
    }
  | { kind: "missing"; sessionKey: string };

export type SessionCatalogContinueProviderResult = {
  sessionKey: string;
  conversationBinding?: {
    summary?: string;
    detachHint?: string;
    data?: Record<string, unknown>;
  };
  afterConversationBound?: () => Promise<void>;
  upstream?: {
    kind: SessionUpstreamKind;
    ref: SessionUpstreamJsonValue;
    marker: SessionUpstreamJsonValue;
  };
};

export type SessionCatalogProvider = {
  id: string;
  label: string;
  audience?: "gateway-operators" | "session-viewers";
  requiresFreshList?: true;
  supportsProfileRelation?: true;
  shareRoute?: SessionCatalogShareRoute;
  ownedRoute?: {
    methods: Partial<SessionCatalogRouteMethods>;
    requiredGrantPluginId?: string;
  };
  supportsProcessHomeIsolation?: true;
  automaticExportHosts?: (params: {
    agentId: string;
    allowProcessHomeFallback: boolean;
  }) => readonly string[] | Promise<readonly string[]>;
  resolveCreateSession?: (params: { agentId?: string }) => SessionCatalogCreateTarget | undefined;
  list: (params: SessionCatalogListProviderParams) => Promise<SessionCatalogHost[]>;
  createListOperation?: (params: SessionCatalogListProviderParams) => {
    next: () => Promise<{ done: false } | { done: true; hosts: SessionCatalogHost[] }>;
    close: () => void;
  };
  read: (params: SessionCatalogReadProviderParams) => Promise<SessionsCatalogReadResult>;
  resolveGatewayConversation?: (params: SessionCatalogContinueProviderParams) => Promise<
    | {
        id: string;
        sessionKey: string;
        agentId: string;
        assertCurrent: () => void;
        release: () => void;
      }
    | undefined
  >;
  continueSession?: (
    params: SessionCatalogContinueProviderParams,
  ) => Promise<SessionCatalogContinueProviderResult>;
  copyToGatewaySession?: (params: SessionCatalogContinueProviderParams) => Promise<{
    displayName?: string;
    preferredModel?: string;
    continuation?: {
      id: string;
      sessionKey: string;
      agentId: string;
      reservedNow: boolean;
      assertCurrent: () => void;
      release: () => void;
      beginCreate: (assertDestinationCurrent: () => void) => Promise<boolean>;
      rollback: () => Promise<void>;
      complete: (assertDestinationCurrent: () => void) => Promise<void>;
      read: SessionCatalogProvider["read"];
    };
  }>;
  checkUpstreamActivity?: (
    probes: SessionUpstreamProbe[],
    policy?: { allowProcessHomeFallback?: boolean },
  ) => Promise<SessionUpstreamActivity[]>;
  archive?: (params: SessionCatalogArchiveProviderParams) => Promise<{ ok: true }>;
  openTerminal?: (request: {
    allowProcessHomeFallback?: boolean;
    agentId?: string;
    hostId: string;
    threadId: string;
    sourceHomeId?: string;
  }) => Promise<SessionCatalogTerminalPlan>;
  startTerminalSession?: (
    request: SessionCatalogStartTerminalProviderParams,
  ) => Promise<SessionCatalogTerminalPlan>;
};

export function listSessionCatalogEntries(params: {
  agentId?: string;
  config: OpenClawConfig;
  runtime: PluginRuntime;
  sessionEntries?: SessionCatalogEntrySnapshot;
}): SessionCatalogAgentEntry[] {
  const requiresExplicitOwner = params.config.agents?.ownership === "explicit";
  const requestedAgentId = resolveCatalogAgentId(params);
  const requestEntries = params.sessionEntries?.entriesForCatalog?.();
  if (requestEntries) {
    return requiresExplicitOwner && requestedAgentId
      ? requestEntries.filter((entry) => entry.agentId === requestedAgentId)
      : requestEntries;
  }
  const defaultAgentId =
    requestedAgentId ?? resolveSessionAgentIds({ config: params.config }).defaultAgentId;
  const agentIds = requiresExplicitOwner
    ? [defaultAgentId]
    : [
        defaultAgentId,
        ...listAgentIds(params.config).filter((agentId) => agentId !== defaultAgentId),
      ];
  return agentIds.flatMap((agentId) => {
    const entries = params.sessionEntries
      ? params.sessionEntries.entriesForAgent(agentId)
      : params.runtime.agent.session.listSessionEntries({
          agentId,
          readOnly: true,
          projection: "list",
        });
    return entries.map((entry) => Object.assign({}, entry, { agentId }));
  });
}

function resolveCatalogAgentId(params: { agentId?: string; config: OpenClawConfig }) {
  return params.agentId || params.config.agents?.ownership === "explicit"
    ? resolveSessionAgentIds({ config: params.config, agentId: params.agentId }).sessionAgentId
    : undefined;
}

export function sessionCatalogAdoptedSourceKey(hostId: string, threadId: string): string {
  return `${hostId}\0${threadId}`;
}

export function sessionCatalogAdoptedSessionKey(prefix: string, source: string): string {
  return `${prefix}${createHash("sha256").update(source).digest("hex")}`;
}

export function listAdoptedSessionCatalogSessions(params: {
  agentId?: string;
  config: OpenClawConfig;
  pluginId: string;
  runtime: PluginRuntime;
  sessionEntries?: SessionCatalogEntrySnapshot;
  sourceFromEntry: (entry: SessionEntry) => { hostId: string; threadId: string } | undefined;
}): Map<string, string> {
  const adopted = new Map<string, string>();
  const requestedAgentId = resolveCatalogAgentId(params);
  const requiresExplicitOwner = params.config.agents?.ownership === "explicit";
  // Avoid both an agent-wide filtered copy and iterator allocations on the frozen snapshot.
  const entries = readSessionCatalogAdoptedEntries(
    params.sessionEntries,
    { pluginId: params.pluginId, sourceFromEntry: params.sourceFromEntry },
    () => params.sessionEntries?.entriesForCatalog?.() ?? listSessionCatalogEntries(params),
  );
  // oxlint-disable-next-line typescript/prefer-for-of -- Frozen-array iterators allocate per row.
  for (let index = 0; index < entries.length; index++) {
    const { sessionKey, entry, agentId } = entries[index]!;
    if (
      (requiresExplicitOwner && agentId !== requestedAgentId) ||
      entry.pluginOwnerId !== params.pluginId ||
      entry.initializationPending === true
    ) {
      continue;
    }
    const source = params.sourceFromEntry(entry);
    if (source) {
      const sourceKey = sessionCatalogAdoptedSourceKey(source.hostId, source.threadId);
      const previous = adopted.get(sourceKey);
      if (!previous || Buffer.compare(Buffer.from(sessionKey), Buffer.from(previous)) > 0) {
        adopted.set(sourceKey, sessionKey);
      }
    }
  }
  return adopted;
}

export function createSessionCatalogAdoptionCoordinator<TResult extends { sessionKey: string }>() {
  const operations = new Map<string, Promise<TResult>>();
  return async (params: {
    sourceKey: string;
    findExisting: () => string | undefined | Promise<string | undefined>;
    create: () => Promise<{ sessionKey: string }>;
    complete: (continued: { sessionKey: string }) => Promise<TResult>;
  }): Promise<TResult> => {
    return await getOrCreatePromise(
      operations,
      params.sourceKey,
      async () => {
        const existing = await params.findExisting();
        const continued = existing
          ? { sessionKey: existing }
          : await params.create().catch(async (error: unknown) => {
              const raced = await params.findExisting();
              if (raced) {
                return { sessionKey: raced };
              }
              throw error;
            });
        return await params.complete(continued);
      },
      { evictOnSettled: true },
    );
  };
}
