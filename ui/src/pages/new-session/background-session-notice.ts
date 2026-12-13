import { sleepWithAbort } from "@openclaw/retry";
import type { AgentWaitResult } from "../../../../src/agents/run-wait.types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { promptComposerNotifications } from "../../app/notifications-auto-prompt.ts";
import { t } from "../../i18n/index.ts";
import { registerCommandPaletteEnglish } from "../../i18n/locales/en-command-palette.ts";
import { normalizeAgentTargetLabel, resolveAgentTextAvatar } from "../../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../../lib/avatar.ts";
import { parseSlashCommand } from "../../lib/chat/commands.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import type { SessionCreateOutcome } from "../../lib/sessions/create.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import {
  areUiSessionKeysEquivalent,
  scopedSessionArtifactKey,
  uiSessionEventMatches,
} from "../../lib/sessions/session-key.ts";
import { parseSessionChangedEvent } from "../../lib/sessions/session-row-reconcile.ts";
import { showToast } from "../../lib/toast.ts";
import { captureSessionNoticeOwner, openSessionNoticeTarget } from "./session-notice-owner.ts";

const RETRY_DELAY_MS = 1_000;

function isRetryingConnection(phase: ApplicationContext["gateway"]["snapshot"]["phase"]) {
  return phase === "connecting" || phase === "starting" || phase === "reconnecting";
}

/** Both launchers use the same accepted-session notice and recovery destination. */
export function showBackgroundSessionCreated(
  readContext: () => ApplicationContext | undefined,
  result: SessionCreateOutcome & { agentId: string },
  onOpen?: () => void,
) {
  const context = readContext();
  if (!context) {
    return;
  }
  registerCommandPaletteEnglish();
  const isCurrentOwner = captureSessionNoticeOwner(context);
  const message =
    result.initialRun.status === "rejected"
      ? t("palette.sessionCreatedWithError", { error: formatUiError(result.initialRun.error) })
      : t(
          result.initialRun.status === "started"
            ? "palette.sessionStarted"
            : "palette.sessionCreated",
        );
  showToast({
    message,
    dedupeKey: `session-create:${result.agentId}:${result.key}`,
    severity: result.initialRun.status === "rejected" ? "error" : "success",
    actionLabel: t("sessionsView.openSession"),
    onAction: () => {
      if (readContext() !== context || !isCurrentOwner()) {
        return;
      }
      openSessionNoticeTarget(context, result.key, result.agentId);
      onOpen?.();
    },
  });
}

/** A yielded run is over, but the session still owes its reply. Watch the next
 * terminal run, including one that finished before agent.wait reported the yield. */
async function waitForResumedSessionRun(
  context: ApplicationContext,
  client: GatewayBrowserClient,
  key: string,
  agentId: string,
  yieldedRunId: string,
  yieldedAt: number | undefined,
): Promise<string | undefined> {
  const terminal = Promise.withResolvers<string | undefined>();
  const stopEvents = context.gateway.subscribeEvents(
    (event) => {
      if (event.event !== "sessions.changed") {
        return;
      }
      const parsed = parseSessionChangedEvent(event.payload);
      if (!parsed) {
        return;
      }
      const [row, envelope] = parsed;
      if (
        (envelope.phase !== "end" && envelope.phase !== "error") ||
        !areUiSessionKeysEquivalent(row.key, key) ||
        (row.agentId && row.agentId !== agentId)
      ) {
        return;
      }
      const runId = row.clientRunId ?? row.runId;
      if (runId && (runId !== yieldedRunId || row.status === "killed")) {
        terminal.resolve(runId);
      }
    },
    {
      rosterEvents: scopedSessionArtifactKey(key, agentId),
      catchUpRoster: () => {
        connected = false;
        observeConnection(context.gateway.snapshot);
      },
    },
  );
  let connected = false;
  // Ignore the answer from a transport that dropped while its description was in flight.
  let currentRead: ReturnType<typeof context.sessions.describe> | undefined;
  const observeConnection = (snapshot: ApplicationContext["gateway"]["snapshot"]) => {
    if (
      snapshot.client !== client ||
      (!isRetryingConnection(snapshot.phase) && snapshot.phase !== "connected")
    ) {
      terminal.resolve(undefined);
      return;
    }
    if (snapshot.phase !== "connected") {
      connected = false;
      currentRead = undefined;
      return;
    }
    if (connected) {
      return;
    }
    connected = true;
    const request = context.sessions.describe({ key, agentId }, { client, refresh: true });
    currentRead = request;
    void request.then(
      ({ session }) => {
        if (currentRead !== request) {
          return;
        }
        if (!session) {
          terminal.resolve(undefined);
        } else if (
          session.lastRunId &&
          session.endedAt !== undefined &&
          (yieldedAt === undefined || session.endedAt >= yieldedAt) &&
          (session.lastRunId !== yieldedRunId || session.status === "killed")
        ) {
          terminal.resolve(session.lastRunId);
        }
      },
      () => {
        if (currentRead === request) {
          terminal.resolve(undefined);
        }
      },
    );
  };
  const stopConnection = context.gateway.subscribe(observeConnection);
  try {
    observeConnection(context.gateway.snapshot);
    return await terminal.promise;
  } finally {
    stopEvents();
    stopConnection();
  }
}

export function prepareBackgroundSessionCompletion(params: {
  enabled: boolean;
  agentId: string;
  client: GatewayBrowserClient;
  context: ApplicationContext;
}): (key: string, runId?: string) => boolean {
  const isCurrentOwner = captureSessionNoticeOwner(params.context);
  return (key, runId) => {
    const normalizedRunId = runId?.trim();
    if (!params.enabled) {
      return false;
    }
    // Creation disposition is independent of whether the Gateway returned a watchable run.
    if (!normalizedRunId) {
      return true;
    }
    const { agentId, client, context } = params;
    void (async () => {
      let watchedRunId = normalizedRunId;
      let result: Partial<AgentWaitResult> | undefined;
      while (!result) {
        try {
          const observed = await client.request<Partial<AgentWaitResult>>(
            "agent.wait",
            { runId: watchedRunId, timeoutMs: 30_000 },
            { timeoutMs: null },
          );
          if (context.gateway.snapshot.client !== client) {
            return;
          }
          const observationalTimeout =
            observed.status === "timeout" &&
            observed.endedAt === undefined &&
            !observed.error &&
            !observed.stopReason &&
            observed.providerStarted !== true;
          if (observed.status === "pending" || observed.pendingError === true) {
            await sleepWithAbort(RETRY_DELAY_MS);
          } else if (observed.status === "ok" && observed.yielded) {
            const resumed = await waitForResumedSessionRun(
              context,
              client,
              key,
              agentId,
              watchedRunId,
              observed.endedAt,
            );
            if (!resumed) {
              return;
            }
            watchedRunId = resumed;
          } else if (observationalTimeout) {
            // Pending startup delivery is not a failed run.
            const initialTurn = context.placementStartup.get(key)?.initialTurn;
            if (initialTurn?.sendState === "failed" && initialTurn.sendRunId === watchedRunId) {
              result = { status: "error", error: initialTurn.sendError };
            } else {
              // A wait deadline is not a run outcome, even after startup custody retires.
              await sleepWithAbort(RETRY_DELAY_MS);
            }
          } else {
            result = observed;
          }
        } catch {
          const gateway = context.gateway.snapshot;
          if (gateway.client !== client || !isRetryingConnection(gateway.phase)) {
            return;
          }
          await sleepWithAbort(RETRY_DELAY_MS);
        }
      }

      if (!isCurrentOwner()) {
        return;
      }
      const gateway = context.gateway.snapshot;
      if (uiSessionEventMatches(gateway, key, agentId)) {
        return;
      }
      const row = context.sessions.state.result?.sessions.find((session) =>
        areUiSessionKeysEquivalent(session.key, key),
      );
      // A finished run needs no label; any other outcome names itself in one muted word.
      const status =
        result.status === "ok"
          ? undefined
          : result.status === "timeout"
            ? t("sessionsView.statusTimeout")
            : result.stopReason === "rpc"
              ? t("chat.handoffSessionStatus.stopped")
              : t("sessionsView.statusFailed");
      const nativeTarget = sessionNavigationTarget({
        face: "chat",
        sessionKey: key,
        fallbackAgentId: agentId,
        exactKey: true,
      });
      context.nativeNotifications?.backgroundSessionCompleted({
        runId: watchedRunId,
        path: nativeTarget.options.pathname,
        ...(nativeTarget.options.search ? { search: nativeTarget.options.search } : {}),
      });
      const agent = context.agents.state.agentsList?.agents.find(
        (entry) => entry.id === agentId,
      ) ?? { id: agentId };
      const identity = context.agentIdentity.get(agentId);
      showToast({
        severity:
          result.status === "ok"
            ? "success"
            : result.status === "timeout"
              ? "error"
              : result.stopReason === "rpc"
                ? undefined
                : "error",
        placement: "top-right",
        avatar: {
          id: agentId,
          name: normalizeAgentTargetLabel(agent, identity),
          avatar: resolveAgentAvatarUrl(agent, identity),
          textAvatar: resolveAgentTextAvatar(agent, identity),
        },
        message: resolveSessionDisplayName(key, row),
        description: status,
        actionLabel: t("sessionsView.openSession"),
        actionHref: sessionNavigationTarget({ context, face: "chat", sessionKey: key, agentId })
          .href,
        onAction: (event) => {
          if (!isCurrentOwner()) {
            event?.preventDefault();
            return;
          }
          const open = () => openSessionNoticeTarget(context, key, agentId);
          if (!event) {
            open();
          } else if (event.type === "click") {
            handleNavigationClick(event, open);
          }
        },
      });
    })();
    return true;
  };
}

/** Browser and background prompts stay on the input event; the new foreground run is server-assigned. */
export function promptNewSessionNotifications(
  context: ApplicationContext,
  input: {
    message: string;
    apiAttachments: readonly unknown[] | undefined;
    pendingPlacement: boolean;
  },
  direct: boolean,
  background: boolean,
  createRequest: Promise<SessionCreateOutcome | null>,
) {
  const bind = promptComposerNotifications(
    context,
    {
      connected: context.gateway.snapshot.phase === "connected",
      directComposerSend: direct && !input.pendingPlacement,
      message: input.message,
      hasAttachments: Boolean(input.apiAttachments?.length),
      isCommand: parseSlashCommand(input.message) !== null,
    },
    !background,
  );
  bind?.(
    createRequest.then((result) =>
      result?.initialRun.status === "started" && result.initialRun.runId
        ? { sessionKey: result.key, runId: result.initialRun.runId }
        : null,
    ),
  );
}
