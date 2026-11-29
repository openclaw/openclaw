import type { WorktreeRecord } from "../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { isNativeLocalGateway } from "../app/native-editor-locality.runtime.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import type { SessionMenuWork } from "./session-menu-solid.tsx";
import type { SidebarMenusOwner } from "./sidebar-menus-types.ts";

// Sidebar and Sessions page menus resolve the checkout path for local editor actions.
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
    // A replacement connection retires pending menu work before starting its successor.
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
        // A replacement provider wrapper may retain the same Gateway and client.
        host.sessionDataContext?.gateway === context.gateway &&
        context.gateway.snapshot.client === client
      ) {
        setWork(work);
      }
    });
  }

  return { load: loadSessionMenuWork, release: releaseSessionMenuWork };
}
