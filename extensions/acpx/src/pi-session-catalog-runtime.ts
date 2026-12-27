import process from "node:process";
import { resolveAcpSessionAvailability } from "openclaw/plugin-sdk/acp-runtime";
import { resolveSessionAgentIdsStrict } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveNodeHostExecutable } from "openclaw/plugin-sdk/node-host";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  createSessionCatalogFamily,
  type SessionCatalogSession,
} from "openclaw/plugin-sdk/session-catalog";
import { createAcpSessionCatalogAdoption } from "openclaw/plugin-sdk/session-catalog-runtime";
import {
  PI_LOCAL_SESSION_HOST_ID,
  PI_SESSIONS_LIST_COMMAND,
  PI_SESSION_CATALOG_MAX_HOSTS,
  PI_SESSION_CATALOG_MAX_PAGE_LIMIT,
  PI_SESSION_ID_PATTERN,
  PI_SESSION_READ_COMMAND,
  PI_TERMINAL_RESUME_COMMAND,
} from "./pi-session-catalog-shared.js";
import {
  isExactPiSessionCursor,
  listLocalPiSessionPage,
  readLocalPiTranscriptPage,
} from "./pi-session-catalog.js";
import { piSessionStore, piSessionStoreAvailable } from "./pi-session-paths.js";
import { checkPiUpstreamActivity, linkContinuedPiSession } from "./pi-session-upstream-activity.js";

const NODE_TIMEOUT_MS = 20_000;
const ACPX_BACKEND_ID = "acpx";
const PI_ACP_AGENT_ID = "pi";
const PI_ADOPTED_SESSION_KEY_PREFIX = "plugin:acpx:catalog-adopt:pi:";

export async function requireLocalPiSession(threadId: string): Promise<SessionCatalogSession> {
  const page = await listLocalPiSessionPage({
    searchTerm: threadId,
    limit: PI_SESSION_CATALOG_MAX_PAGE_LIMIT,
  });
  const session = page.sessions.find((candidate) => candidate.threadId === threadId);
  if (!session) {
    throw new Error("Pi session is unavailable");
  }
  return session;
}

function currentPiCatalogConfig(api: OpenClawPluginApi): OpenClawConfig {
  return api.runtime.config.current() as OpenClawConfig;
}

function resolvePiContinuationAvailability(
  api: OpenClawPluginApi,
): { available: true } | { available: false; message: string } {
  const availability = resolveAcpSessionAvailability({
    config: currentPiCatalogConfig(api),
    backendId: ACPX_BACKEND_ID,
    agentId: PI_ACP_AGENT_ID,
  });
  if (!availability.available) {
    return availability;
  }
  const executable = resolveNodeHostExecutable("pi", {
    env: process.env,
    pathEnv: process.env.PATH ?? "",
    strategy: "fallback",
  });
  return executable ? { available: true } : { available: false, message: "Pi CLI is unavailable" };
}

function assertPiLocalAccess(hostId: string, allowProcessHomeFallback?: boolean): void {
  if (
    hostId === PI_LOCAL_SESSION_HOST_ID &&
    allowProcessHomeFallback === false &&
    piSessionStore(process.env).usesProcessHomeFallback
  ) {
    throw new Error("local Pi sessions are unavailable in isolated state");
  }
}

export {
  listLocalPiSessionPage as listPiSessions,
  readLocalPiTranscriptPage as readPiSession,
} from "./pi-session-catalog.js";

export function createPiSessionCatalogRuntime(api: OpenClawPluginApi) {
  const adoption = createAcpSessionCatalogAdoption({
    api,
    config: () => currentPiCatalogConfig(api),
    catalogId: PI_ACP_AGENT_ID,
    hostId: PI_LOCAL_SESSION_HOST_ID,
    keyPrefix: PI_ADOPTED_SESSION_KEY_PREFIX,
    markerPluginId: "acpx",
    markerKey: "piSessionCatalog",
    read: readLocalPiTranscriptPage,
  });
  return createSessionCatalogFamily(
    {
      runtime: api.runtime,
      local: {
        hostId: PI_LOCAL_SESSION_HOST_ID,
        label: "Local Pi",
        available: (query) => {
          const store = piSessionStore(process.env);
          return (
            (query.allowProcessHomeFallback !== false || !store.usesProcessHomeFallback) &&
            piSessionStoreAvailable(process.env, store)
          );
        },
        list: async (query) => {
          const page = await listLocalPiSessionPage(
            {
              limit: query.limitPerHost,
              ...(query.search ? { searchTerm: query.search } : {}),
              cursor: query.cursors?.[PI_LOCAL_SESSION_HOST_ID],
            },
            true,
            query.exportSource,
          );
          return {
            ...page,
            sessions: page.sessions.map((session) =>
              Object.assign(session, {
                exportPolicy: {
                  origin: "native-local" as const,
                  automatic: true,
                  stableHostThreadIdentity: true as const,
                },
              }),
            ),
          };
        },
        read: async (request) =>
          await readLocalPiTranscriptPage(
            {
              threadId: request.threadId,
              ...(request.limit ? { limit: request.limit } : {}),
              ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
            },
            request.sourceHomeId,
          ),
        assertAccess: assertPiLocalAccess,
      },
      node: {
        listCommand: PI_SESSIONS_LIST_COMMAND,
        readCommand: PI_SESSION_READ_COMMAND,
        terminalCommand: PI_TERMINAL_RESUME_COMMAND,
        get timeoutMs() {
          return resolveTimeoutMs("plugin.acpx.pi-catalog-node", NODE_TIMEOUT_MS, api.config);
        },
        maxHosts: PI_SESSION_CATALOG_MAX_HOSTS,
        maxPageLimit: PI_SESSION_CATALOG_MAX_PAGE_LIMIT,
        sessionIdPattern: PI_SESSION_ID_PATTERN,
      },
      capabilities: {
        local: () => ({
          canContinue: resolvePiContinuationAvailability(api).available,
          canOpenTerminal:
            resolveNodeHostExecutable("pi", {
              env: process.env,
              pathEnv: process.env.PATH ?? "",
              strategy: "fallback",
            }) !== undefined,
        }),
        node: (node) => {
          const commands = node.invocableCommands ?? node.commands;
          return {
            canContinue: false,
            canOpenTerminal: commands?.includes(PI_TERMINAL_RESUME_COMMAND) === true,
          };
        },
        project: (session, capabilities) => ({
          ...session,
          canContinue: capabilities.canContinue && session.canContinue,
          canOpenTerminal: capabilities.canOpenTerminal,
        }),
      },
      messages: {
        invalidNodeCursor: "Pi node returned an invalid cursor",
        invalidNodeSessionPage: "Pi node returned an invalid session page",
        invalidNodeTranscriptPage: "Pi node returned an invalid chat history page",
        invalidHostId: "Pi session catalog hostId is invalid",
        localReadFailed: "Local Pi sessions are unavailable",
        nodeInvokeFailed: "Paired node Pi sessions are unavailable",
        nodeReadUnavailable: "paired-node Pi session host is unavailable",
        nodeTerminalUnavailable: "paired-node Pi terminal is unavailable",
        sessionUnavailable: "Pi session is unavailable",
      },
      continuation: {
        resolveAgentId: (agentId) =>
          resolveSessionAgentIdsStrict({ config: api.config, agentId }).sessionAgentId,
        availability: () => resolvePiContinuationAvailability(api),
        listAdopted: (agentId, sessionEntries) => adoption.listAdopted(agentId, sessionEntries),
        loadSession: requireLocalPiSession,
        validateSession: (session) => {
          if (!session.canContinue) {
            throw new Error("Pi session is outside the session store supported by pi-acp");
          }
        },
        create: (params) => adoption.create(params),
        complete: async (continued, threadId) =>
          await linkContinuedPiSession(continued.sessionKey, threadId),
        nodeReadOnlyMessage: "paired-node Pi session rows are view-only",
      },
      terminal: {
        executable: "pi",
        uploadPathStyle: "native",
        args: (threadId) => ["--session", threadId],
        title: (threadId) => `pi --session ${threadId.slice(0, 12)}…`,
        requireLocalSession: requireLocalPiSession,
        unavailableMessage: "Pi CLI is unavailable",
      },
      checkUpstreamActivity: (probes, policy) =>
        checkPiUpstreamActivity(
          probes.filter(
            (probe) =>
              probe.hostId !== PI_LOCAL_SESSION_HOST_ID ||
              policy?.allowProcessHomeFallback !== false ||
              !piSessionStore(process.env).usesProcessHomeFallback,
          ),
        ),
    },
    isExactPiSessionCursor,
  );
}
