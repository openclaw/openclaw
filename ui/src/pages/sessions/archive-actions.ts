import type { GatewaySessionRow } from "../../api/types.ts";
import { selectApplicationSession } from "../../app/agent-selection.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import {
  resolveUiDefaultAgentId,
  resolveUiSessionRowAgentId,
} from "../../lib/sessions/session-key.ts";
import type { SessionsPageMutationResult } from "./mutation-runner.ts";
import type { SessionsPageRequestScope } from "./request-scope.ts";

export function createSessionsArchive(host: {
  captureScope: (
    options?: Pick<SessionsPageRequestScope, "allowDeferred">,
  ) => SessionsPageRequestScope | null;
  clearError: () => void;
  isCurrent: (scope: SessionsPageRequestScope) => boolean;
  publishError: (scope: SessionsPageRequestScope, error: unknown) => SessionsPageMutationResult;
  refresh: (scope: SessionsPageRequestScope) => Promise<unknown>;
  agentId: (key: string, context: ApplicationContext) => string | undefined;
}) {
  const loadOperations = () =>
    retryControlUiImport(() => import("../../components/session-organizer-archive.runtime.ts"));

  function actionHost(scope: SessionsPageRequestScope) {
    return {
      sessionData: {
        isSessionMutationScopeCurrent: () => host.isCurrent(scope),
        publishSessionMutationError: (_candidate: unknown, error: unknown) => {
          host.publishError(scope, error);
        },
        refreshSidebarSessions: async () => {
          await host.refresh(scope);
        },
      },
      pruneSidebarSessionEntry: (key: string) => {
        scope.context.navigation.update({
          sidebarEntries: scope.context.navigation.snapshot.sidebarEntries.filter(
            (entry) => entry !== "session:" + key,
          ),
        });
      },
      selectSession: (key: string) => {
        selectApplicationSession({
          selection: scope.context.agentSelection,
          gateway: scope.gateway,
          sessionKey: key,
          agentId: host.agentId(key, scope.context),
        });
      },
      sidebarSessionStatusFilter: () => "all" as const,
    };
  }

  function actionRow(row: GatewaySessionRow, hasDescendants = false) {
    return {
      ...row,
      label: resolveSessionDisplayName(row.key, row),
      pinned: row.pinned === true,
      active: false,
      hasArchiveDescendants: hasDescendants,
    };
  }

  function mutationScopeFor(scope: SessionsPageRequestScope, row?: GatewaySessionRow) {
    const fallbackAgentId =
      scope.context.agentSelection.state.selectedId ??
      resolveUiDefaultAgentId({
        agentsList: scope.context.agents.state.agentsList,
        hello: scope.gateway.snapshot.hello,
      });
    return {
      ...scope,
      selectedAgentId: row ? resolveUiSessionRowAgentId(row, fallbackAgentId) : fallbackAgentId,
    };
  }

  async function archive(
    row: GatewaySessionRow,
    hasDescendants = false,
  ): Promise<SessionsPageMutationResult | void> {
    const scope = host.captureScope({ allowDeferred: true });
    if (!scope) {
      return;
    }
    host.clearError();
    try {
      const operations = await loadOperations();
      if (!host.isCurrent(scope)) {
        return "stale";
      }
      const session = actionRow(row, hasDescendants);
      const mutationScope = mutationScopeFor(scope, row);
      const choice = await operations.confirmSessionArchive(session, mutationScope, () =>
        host.isCurrent(scope),
      );
      if (!choice) {
        return;
      }
      return operations.archiveConfirmedSessionsWithUndo(
        actionHost(scope),
        choice.kind === "tree" ? choice.rows : [session],
        mutationScope,
      );
    } catch (error) {
      return host.publishError(scope, error);
    }
  }

  async function archiveMany(
    rows: readonly GatewaySessionRow[],
  ): Promise<SessionsPageMutationResult | void> {
    const scope = host.captureScope({ allowDeferred: true });
    if (!scope || rows.length === 0) {
      return;
    }
    host.clearError();
    try {
      const operations = await loadOperations();
      if (!host.isCurrent(scope)) {
        return "stale";
      }
      return operations.archiveSessionsWithUndo(
        actionHost(scope),
        rows.map((row) => actionRow(row)),
        mutationScopeFor(scope),
      );
    } catch (error) {
      return host.publishError(scope, error);
    }
  }
  async function restoreMany(
    rows: readonly GatewaySessionRow[],
  ): Promise<readonly Pick<GatewaySessionRow, "key" | "sessionId">[]> {
    const scope = host.captureScope({ allowDeferred: true });
    if (!scope || rows.length === 0) {
      return [];
    }
    host.clearError();
    try {
      const { patchSessionRows } = await retryControlUiImport(
        () => import("../../components/session-organizer-batch-mutations.ts"),
      );
      if (!host.isCurrent(scope)) {
        return [];
      }
      const restored = await patchSessionRows(
        actionHost(scope),
        rows.map((row) => actionRow(row)),
        { archived: false },
        mutationScopeFor(scope),
        { sessionScope: true },
      );
      return restored ?? [];
    } catch (error) {
      host.publishError(scope, error);
      return [];
    }
  }
  return { archive, archiveMany, restoreMany };
}
