import { listen } from "../lib/reactive/listener.ts";
import { isSessionRunStateActive, isSessionWorking } from "../lib/session-run-state.ts";
import { normalizeAgentId, parseAgentSessionKey } from "../lib/sessions/session-key.ts";
import {
  CHAT_PANE_LIFECYCLE_CHANGED_EVENT,
  CHAT_RUN_ACTIVITY_CHANGED_EVENT,
} from "../pages/chat/chat-history-events.ts";
import type { ChatPaneElement } from "../pages/chat/chat-pane.tsx";
import type { ChatRunUiStatus } from "../pages/chat/run-lifecycle.ts";
import type { ApplicationContext } from "./context.ts";
import {
  applyControlUiFaviconStatus,
  invalidateControlUiFaviconPalette,
} from "./control-ui-environment-presentation.runtime.ts";
import { connectControlUiFaviconArtwork } from "./control-ui-favicon-artwork.runtime.ts";
import { controlUiPaletteStyle } from "./control-ui-palette-style.ts";
import { gatewayPresentationScope } from "./gateway-presentation-scope.ts";
import { sessionQuestions } from "./session-questions.ts";

export function connectControlUiFavicon(
  shell: HTMLElement,
  context: Parameters<typeof connectControlUiFaviconArtwork>[0] &
    Pick<ApplicationContext, "sessions" | "overlays">,
  readPanes: () => readonly Pick<ChatPaneElement, "runActivity">[],
  startedAt = Date.now(),
): () => void {
  invalidateControlUiFaviconPalette();
  let scopeStartedAt = startedAt;
  let disposed = false;
  let unread = false;
  let client = context.gateway.snapshot.client;
  let agentId = context.agentSelection.state.selectedId;
  let scope = gatewayPresentationScope(context.gateway);
  let activeRosterSessions = new Map<string, string | undefined>();
  const seenCompletions = new WeakSet<ChatRunUiStatus>();
  const questions = sessionQuestions(context.gateway);

  function synchronizeScope() {
    const snapshot = context.gateway.snapshot;
    const nextScope = gatewayPresentationScope(context.gateway);
    const nextAgentId = context.agentSelection.state.selectedId;
    if (client !== snapshot.client || agentId !== nextAgentId || scope !== nextScope) {
      unread = false;
      activeRosterSessions.clear();
      scopeStartedAt = Date.now();
      client = snapshot.client;
      agentId = nextAgentId;
      scope = nextScope;
    }
  }

  function synchronize() {
    if (disposed) {
      return;
    }
    synchronizeScope();
    const snapshot = context.gateway.snapshot;
    let working = false;
    for (const pane of readPanes()) {
      const activity = pane.runActivity;
      const completion = activity?.completion;
      const unseen = completion && !seenCompletions.has(completion);
      if (completion) {
        seenCompletions.add(completion);
      }
      if (!activity || activity.client !== client || activity.agentId !== agentId) {
        continue;
      }
      working ||= activity.working;
      if (
        unseen &&
        completion.phase === "done" &&
        completion.occurredAt >= scopeStartedAt &&
        document.visibilityState === "hidden"
      ) {
        unread = true;
      }
    }
    const sessionResult = context.sessions.state.result;
    if (snapshot.phase === "connected" && sessionResult) {
      const nextActive = new Map<string, string | undefined>();
      for (const row of sessionResult.sessions) {
        const rowAgent = normalizeAgentId(
          row.agentId ??
            parseAgentSessionKey(row.key)?.agentId ??
            context.sessions.state.agentId ??
            "",
        );
        if (rowAgent !== agentId) {
          continue;
        }
        working ||= isSessionWorking({
          hasActiveRun: context.sessions.isRunVisuallyActive(row),
          waitingForBackgroundProcess: row.waitingForBackgroundProcess,
        });
        if (isSessionRunStateActive(row)) {
          nextActive.set(row.key, row.sessionId);
        } else if (
          row.status === "done" &&
          activeRosterSessions.has(row.key) &&
          activeRosterSessions.get(row.key) === row.sessionId &&
          document.visibilityState === "hidden"
        ) {
          unread = true;
        }
      }
      activeRosterSessions = nextActive;
    }
    if (document.visibilityState === "visible") {
      unread = false;
    }
    const attention =
      context.overlays.snapshot.approvalQueue.length > 0 || questions.pending.length > 0;
    applyControlUiFaviconStatus(
      attention
        ? "attention"
        : working
          ? "working"
          : unread
            ? "done"
            : snapshot.phase !== "connected"
              ? "disconnected"
              : "idle",
    );
  }

  const stops = [
    questions.subscribe(synchronize),
    context.gateway.subscribe(synchronize),
    context.overlays.subscribe(synchronize),
    context.agentSelection.subscribe(synchronize),
    context.sessions.subscribe(synchronize),
    listen(document, "visibilitychange", synchronize),
    listen(shell, CHAT_RUN_ACTIVITY_CHANGED_EVENT, synchronize),
    listen(shell, CHAT_PANE_LIFECYCLE_CHANGED_EVENT, synchronize),
  ];
  const root = document.documentElement;
  let previousPaletteStyle = controlUiPaletteStyle(root);
  const palette = new MutationObserver((records) => {
    const nextPaletteStyle = controlUiPaletteStyle(root);
    if (
      records.every((record) => record.attributeName === "style") &&
      nextPaletteStyle === previousPaletteStyle
    ) {
      return;
    }
    previousPaletteStyle = nextPaletteStyle;
    invalidateControlUiFaviconPalette();
    synchronize();
  });
  palette.observe(root, {
    attributes: true,
    attributeFilter: ["style", "data-theme", "data-theme-mode", "data-theme-mascot"],
  });
  synchronize();
  const stopArtwork = connectControlUiFaviconArtwork(context);
  return () => {
    stopArtwork();
    disposed = true;
    stops.forEach((stop) => stop());
    palette.disconnect();
    applyControlUiFaviconStatus("idle");
  };
}
