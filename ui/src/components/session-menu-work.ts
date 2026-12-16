import type { WorktreeRecord } from "../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { isNativeLocalGateway } from "../app/native-editor-locality.runtime.ts";
import { retryControlUiImport } from "../app/stale-chunk-reload.ts";
import { formatUiError } from "../lib/format-error.ts";
import { showToast } from "../lib/toast.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import type { SessionMenuWork } from "./session-menu-solid.tsx";
import type { SidebarMenusOwner } from "./sidebar-menus-types.ts";

export async function fetchSessionMenuWork(params: {
  client: Pick<GatewayBrowserClient, "request">;
  worktreeId?: string;
  execNode?: string;
}): Promise<SessionMenuWork | null> {
  const worktreeId = params.worktreeId;
  if (!worktreeId || params.execNode || !isNativeLocalGateway()) {
    return null;
  }
  try {
    const result = await params.client.request<{ worktrees: WorktreeRecord[] }>(
      "worktrees.list",
      {},
    );
    const record = result.worktrees.find(
      (candidate) => candidate.id === worktreeId && candidate.removedAt === undefined,
    );
    return record ? { worktreePath: record.path } : null;
  } catch {
    return null;
  }
}

export function createSessionMenuWork(
  host: SidebarMenusOwner,
  setWork: (work: SessionMenuWork | null) => void,
) {
  let stopSessionMenuGateway: (() => void) | undefined;
  let sessionMenuWorkVersion = 0;

  function releaseSessionMenuWork() {
    sessionMenuWorkVersion += 1;
    stopSessionMenuGateway?.();
    stopSessionMenuGateway = undefined;
  }

  function loadSessionMenuWork(session: SidebarRecentSession) {
    releaseSessionMenuWork();
    const version = sessionMenuWorkVersion;
    setWork(null);
    const context = host.sessionDataContext;
    if (!session.worktreeId || !context || session.execNode) {
      return;
    }
    const snapshot = context.gateway.snapshot;
    const client = snapshot.phase === "connected" ? snapshot.client : null;
    stopSessionMenuGateway = context.gateway.subscribe((next) => {
      if (next.phase === "connected" && next.client !== client) {
        loadSessionMenuWork(session);
      }
    });
    if (!client) {
      return;
    }
    void fetchSessionMenuWork({
      client,
      worktreeId: session.worktreeId,
    }).then((work) => {
      if (
        version === sessionMenuWorkVersion &&
        host.sessionDataContext?.gateway === context.gateway &&
        context.gateway.snapshot.client === client
      ) {
        setWork(work);
      }
    });
  }

  return { load: loadSessionMenuWork, release: releaseSessionMenuWork };
}

export async function moveSessionFromMenu(params: {
  context: ApplicationContext;
  row: GatewaySessionRow;
  fallbackAgentId: string;
  currentRow: () => GatewaySessionRow | undefined;
  isCurrent: () => boolean;
  onAdmittedCommand?: (completion: Promise<void>) => void;
  publishError?: (error: unknown) => void;
}): Promise<void> {
  const { context, row } = params;
  const sessions = context.sessions;
  const client = context.gateway.snapshot.client;
  const revision = context.gateway.connectionRevision;
  const hello = context.gateway.snapshot.hello;
  const isCurrent = () =>
    params.isCurrent() &&
    context.sessions === sessions &&
    context.gateway.snapshot.client === client &&
    context.gateway.connectionRevision === revision &&
    context.gateway.snapshot.hello === hello;
  const publishError: (error: unknown) => void =
    params.publishError ??
    ((error) => showToast({ severity: "error", message: formatUiError(error) }));
  try {
    const { changeSessionPlacement } = await retryControlUiImport(
      () => import("./session-placement.runtime.ts"),
    );
    await changeSessionPlacement({
      client,
      gatewaySnapshot: context.gateway.snapshot,
      currentGatewaySnapshot: () => context.gateway.snapshot,
      requiredProfile: () => context.agents.state.agentsList?.sessionPlacement?.requiredProfile?.id,
      mode: "move",
      pendingKey: null,
      row,
      fallbackAgentId: params.fallbackAgentId,
      currentRow: params.currentRow,
      isCurrent,
      onAdmittedCommand: params.onAdmittedCommand,
      onPendingChange: () => {},
      publishError,
      reconcileMutation: (agentId) => sessions.reconcileMutation(agentId),
    });
  } catch (error) {
    if (isCurrent()) {
      publishError(error);
    }
  }
}
