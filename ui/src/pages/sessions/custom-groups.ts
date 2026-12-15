import type { GatewaySessionRow } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { collectKnownSessionGroups } from "../../lib/sessions/grouping.ts";
import { isPinnableUiSessionRow, isSubagentSessionKey } from "../../lib/sessions/session-key.ts";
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
  moveToGroup: (
    session: GatewaySessionRow,
    category: string | null,
    scope: SessionsPageRequestScope,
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

  async function assign(key: string, category: string | null) {
    const session = state.result?.sessions.find((row) => row.key === key);
    if (!session) {
      return undefined;
    }
    if (
      (session.category?.trim() || null) === category &&
      (isSubagentSessionKey(session.key) || isPinnableUiSessionRow(session))
    ) {
      return undefined;
    }
    const scope = host.captureScope();
    if (!scope) {
      return undefined;
    }
    if (category && !known().includes(category)) {
      const remembered = await remember(category, scope);
      if (remembered !== "completed") {
        return remembered;
      }
    }
    return host.moveToGroup(session, category, scope);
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
    const assigned = await host.moveToGroup(session, name, scope);
    return typeof assigned === "object"
      ? formatUiError(assigned.error)
      : assigned === "stale"
        ? t("sessionsView.newGroupStale")
        : null;
  }

  return { known, remember, assign, create };
}
