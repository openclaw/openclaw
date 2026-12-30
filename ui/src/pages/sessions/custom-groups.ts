import type { GatewaySessionRow } from "../../api/types.ts";
import { isSidebarSessionChild } from "../../components/app-sidebar-session-parent.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { collectKnownSessionGroups } from "../../lib/sessions/grouping.ts";
import type { SessionPatch } from "../../lib/sessions/patch.ts";
import { expectedSessionPlacement } from "../../lib/sessions/placement-guards.ts";
import { keepsThreadOnGroupChange } from "../../lib/sessions/sidebar-placement.ts";
import type { SessionsPageMutationResult } from "./mutation-runner.ts";
import type { createSessionsDialog } from "./page-dialog.ts";
import type { SessionsPageRequestScope } from "./request-scope.ts";
import type { SessionsPageState } from "./sessions-page-state.types.ts";

export function createSessionGroups(host: {
  state: Pick<SessionsPageState, "result" | "error">;
  customGroups: () => readonly string[];
  captureScope: () => SessionsPageRequestScope | null;
  isCurrent: (scope: SessionsPageRequestScope) => boolean;
  accessError: (scope: SessionsPageRequestScope) => string | null;
  patch: (
    key: string,
    patch: SessionPatch,
    scope: SessionsPageRequestScope,
    expectedSessionId?: string,
  ) => Promise<SessionsPageMutationResult>;
  dialog: Pick<ReturnType<typeof createSessionsDialog>, "open">;
}) {
  const { state } = host;
  const known = () => [
    ...new Set(collectKnownSessionGroups(host.customGroups(), state.result?.sessions ?? [])),
  ];

  async function remember(
    name: string,
    scope = host.captureScope(),
  ): Promise<SessionsPageMutationResult> {
    if (!scope) {
      return "stale";
    }
    const accessError = host.accessError(scope);
    if (accessError) {
      return { status: "failed", error: accessError };
    }
    state.error = null;
    if (known().includes(name)) {
      return "completed";
    }
    try {
      const written = await scope.sessions.groupsCreate(name);
      return written === "completed" && host.isCurrent(scope) ? "completed" : "stale";
    } catch (error) {
      if (!host.isCurrent(scope)) {
        return "stale";
      }
      state.error = error;
      return { status: "failed", error };
    }
  }

  function assignmentPatch(
    session: GatewaySessionRow,
    category: string | null,
    scope: SessionsPageRequestScope,
  ): SessionPatch {
    return {
      category,
      ...(!keepsThreadOnGroupChange(session) && isSidebarSessionChild(session, scope.context)
        ? { ...expectedSessionPlacement(session), sidebarRoot: true }
        : {}),
    };
  }

  async function assign(key: string, category: string | null) {
    const session = state.result?.sessions.find((row) => row.key === key);
    if (!session) {
      return undefined;
    }
    const scope = host.captureScope();
    if (!scope) {
      return undefined;
    }
    const patch = assignmentPatch(session, category, scope);
    if ((session.category?.trim() || null) === category && !patch.sidebarRoot) {
      return undefined;
    }
    if (category && !known().includes(category)) {
      const remembered = await remember(category, scope);
      if (remembered !== "completed") {
        return remembered;
      }
    }
    return host.patch(key, patch, scope, session.sessionId);
  }

  async function create(sessionKey?: string) {
    const session = state.result?.sessions.find((row) => row.key === sessionKey);
    if (sessionKey && !session?.sessionId) {
      state.error = t("common.refresh");
      return;
    }
    await host.dialog.open(() => ({
      title: t("sessionsView.newGroupTitle"),
      label: t("sessionsView.newGroupPrompt"),
      submitLabel: t("sessionsView.newGroupCreate"),
      requireValue: true,
      submit: (name) => write(name, session),
    }));
  }

  async function write(name: string, session?: GatewaySessionRow): Promise<string | null> {
    state.error = null;
    const scope = host.captureScope();
    if (!scope) {
      return t("sessionsView.newGroupFailed");
    }
    const remembered = await remember(name, scope);
    if (remembered !== "completed") {
      return typeof remembered === "object"
        ? formatUiError(remembered.error)
        : t("sessionsView.newGroupStale");
    }
    if (!session) {
      return null;
    }
    const assigned = await host.patch(
      session.key,
      assignmentPatch(session, name, scope),
      scope,
      session.sessionId,
    );
    return typeof assigned === "object"
      ? formatUiError(assigned.error)
      : assigned === "stale"
        ? t("sessionsView.newGroupStale")
        : null;
  }

  return { known, remember, assign, create };
}
