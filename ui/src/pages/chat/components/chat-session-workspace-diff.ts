import type { SessionsDiffResult } from "../../../../../packages/gateway-protocol/src/index.js";
import { hasOperatorSelfReadAccess } from "../../../app/operator-access.ts";
import { t } from "../../../i18n/index.ts";
import { isRetryableGatewayReadError } from "../../../lib/gateway-errors.ts";
import { isGatewayMethodAdvertised } from "../../../lib/gateway-methods.ts";
import { readWorkspaceFileText } from "./chat-session-workspace-file-content.ts";
import {
  getSessionWorkspace,
  isCurrentSessionWorkspace,
  sessionWorkspaceForHost,
  trackSessionCheckoutSidebar,
} from "./chat-session-workspace-state.ts";
import type { SessionWorkspaceHost } from "./chat-session-workspace-types.ts";
import type {
  SessionWorkspacePreview,
  SidebarContent,
  SidebarSelection,
} from "./chat-sidebar-content-types.ts";

export function resolveSessionWorkspaceDiff(
  state: SessionWorkspaceHost,
  openFile: (path: string) => Promise<SessionWorkspacePreview | undefined> | undefined,
  canEditFile: (path: string) => Promise<boolean>,
): SidebarSelection | null {
  const workspace = getSessionWorkspace(state);
  const client = state.client;
  if (isGatewayMethodAdvertised(state, "sessions.diff") !== true || !client) {
    return null;
  }
  const reason = state.sessionWorkspaceReadDisabledReason;
  if (reason === undefined || !hasOperatorSelfReadAccess(state.hello?.auth ?? null)) {
    return null;
  }
  if (reason) {
    return { kind: "unavailable", message: reason, permission: true };
  }
  if (state.sessionWorktreeRemoved) {
    return { kind: "unavailable", message: t("chat.composer.workspaceRemoved") };
  }
  if (workspace.diffContent) {
    return workspace.diffContent;
  }
  const sessionKey = state.sessionKey;
  const agentId = workspace.agentId;
  const canLoadFileText =
    isGatewayMethodAdvertised(state, "sessions.files.get") === true && Boolean(state.client);
  let latestUncommittedLoad: Promise<SessionsDiffResult> | undefined;
  const uncommittedLoads = new Map<boolean, Promise<SessionsDiffResult>>();
  const canRead = () =>
    state.sessionWorkspaceReadDisabledReason === null &&
    hasOperatorSelfReadAccess(state.hello?.auth ?? null) &&
    !state.sessionWorktreeRemoved &&
    isCurrentSessionWorkspace(state, workspace) &&
    workspace.diffContent?.load === content.load;
  const content: Extract<SidebarContent, { kind: "session-diff" }> = {
    kind: "session-diff",
    owner: workspace,
    load: (scope, options) => {
      if (!canRead()) {
        return Promise.reject(
          new Error(state.sessionWorkspaceReadDisabledReason ?? t("chat.detailPanel.unavailable")),
        );
      }
      const summaryOnly = options?.summaryOnly === true;
      const pending = scope.scope === "uncommitted" && uncommittedLoads.get(summaryOnly);
      if (pending && !options?.refresh) {
        return pending;
      }
      const read = () =>
        client.request<SessionsDiffResult>("sessions.diff", {
          sessionKey,
          ...(agentId ? { agentId } : {}),
          ...scope,
          ...(summaryOnly ? { summaryOnly } : {}),
          poll: !options?.refresh,
        });
      const request = read().catch((error: unknown) => {
        if (
          isRetryableGatewayReadError(error, "sessions.diff") &&
          "retryable" in error &&
          !error.retryAfterMs &&
          state.connected &&
          state.client === client &&
          canRead()
        ) {
          return read();
        }
        throw error;
      });
      if (scope.scope !== "uncommitted") {
        return request;
      }
      const load: Promise<SessionsDiffResult> = request
        .then((result) => {
          if (latestUncommittedLoad === load) {
            content.onResult?.({ owner: workspace, scope, result });
          }
          return result;
        })
        .finally(() => {
          if (uncommittedLoads.get(summaryOnly) === load) {
            uncommittedLoads.delete(summaryOnly);
          }
          if (latestUncommittedLoad === load) {
            latestUncommittedLoad = undefined;
          }
        });
      latestUncommittedLoad = load;
      uncommittedLoads.set(summaryOnly, load);
      return load;
    },
    requestUncommitted: () => {
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const refresh = async () => {
        const current = workspace.diffContent;
        if (
          !active ||
          !state.connected ||
          !isCurrentSessionWorkspace(state, workspace) ||
          current?.load !== content.load
        ) {
          return;
        }
        try {
          const result = await content.load({ scope: "uncommitted" }, { summaryOnly: true });
          if (active && result.computing) {
            timer = setTimeout(() => void refresh(), 500);
          }
        } catch {}
      };
      void refresh();
      return () => {
        active = false;
        clearTimeout(timer);
      };
    },
    onResult: ({ owner, scope, result }) => {
      const current = workspace.diffContent;
      if (
        owner !== workspace ||
        result.computing ||
        scope.scope !== "uncommitted" ||
        state.sessionWorktreeRemoved ||
        !isCurrentSessionWorkspace(state, workspace) ||
        !current ||
        current.load !== content.load ||
        current.uncommitted === result
      ) {
        return;
      }
      current.uncommitted = result;
      sessionWorkspaceForHost(state).publish();
    },
    loadFileText: canLoadFileText
      ? async (path) => {
          try {
            const result = await state.sessions.getFile(sessionKey, path, {
              agentId,
            });
            return readWorkspaceFileText(result?.file);
          } catch {
            return null;
          }
        }
      : undefined,
    canEditFile: canLoadFileText ? canEditFile : undefined,
    openFile,
  };
  trackSessionCheckoutSidebar(content);
  workspace.diffContent = content;
  return content;
}
