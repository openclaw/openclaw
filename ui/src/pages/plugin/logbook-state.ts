import { onSettled } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { projectMutableSource } from "../../lib/reactive/projection.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { showToast } from "../../lib/toast.ts";
import type {
  LogbookStatusPayload,
  LogbookTimelinePayload,
  LogbookUiState,
} from "./logbook-types.ts";

const FRAME_PREVIEW_CACHE_LIMIT = 48;
const POLL_INTERVAL_MS = 30_000;

export function localDayKey(date = new Date()): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function shiftDay(day: string, deltaDays: number): string {
  const base = new Date(`${day}T12:00:00`);
  base.setDate(base.getDate() + deltaDays);
  return localDayKey(base);
}

export function createLogbook(
  initialClient: GatewayBrowserClient | null,
  getRetired?: () => Promise<void>,
) {
  const state: LogbookUiState = {
    day: localDayKey(),
    status: null,
    timeline: null,
    loading: false,
    todayPending: false,
    error: null,
    framePreviews: new Map(),
    framePreviewFailed: new Set(),
    standup: null,
    standupLoading: false,
    askAnswer: null,
    askLoading: false,
    capturePending: false,
    analysisPending: false,
    analysisError: null,
  };
  let client = initialClient;
  let dayPinned = false;
  let backgroundRefresh: Promise<void> | null = null;
  let backgroundRefreshQueued = false;
  let connectionRetry: ReturnType<typeof setTimeout> | undefined;
  let dayLifetime = Promise.withResolvers<void>();
  const pendingStandups = new Set<string>();
  const frameLoads = new Map<number, Promise<string | undefined>>();
  let notify = () => {};
  type PendingAction = "capturePending" | "analysisPending" | "standupLoading" | "askLoading";
  const actionToasts = new Map<PendingAction, AbortController>();
  function dismissActionToast(action: PendingAction) {
    actionToasts.get(action)?.abort();
    actionToasts.delete(action);
  }
  let errorOwner: "load" | "standupLoading" | "askLoading" = "load";
  function setError(error: string | null, owner: typeof errorOwner = "load") {
    state.error = error;
    errorOwner = owner;
  }
  const projection = projectMutableSource(state, (source) => source);
  notify = projection.publish;
  function resetDay(day: string) {
    dismissActionToast("standupLoading");
    dayLifetime.resolve();
    dayLifetime = Promise.withResolvers<void>();
    state.day = day;
    state.timeline = null;
    state.standup = null;
    state.standupLoading = pendingStandups.has(day);
    state.askAnswer = null;
    state.askLoading = false;
    if (errorOwner === "askLoading" || errorOwner === "standupLoading") {
      setError(null);
    }
  }

  let loadGeneration = 0;

  async function load(opts?: { day?: string; today?: boolean; silent?: boolean }) {
    const current = client;
    const toToday = !opts?.day && opts?.today === true;
    if (!current || (toToday && state.todayPending)) {
      return;
    }
    if (opts?.day) {
      dayPinned = true;
      if (opts.day !== state.day) {
        resetDay(opts.day);
      }
    } else if (toToday) {
      dayPinned = false;
    }
    const requestedDay = state.day;
    const statusAtStart = state.status;
    const generation = ++loadGeneration;
    const pinnedTimeline = dayPinned && state.status !== null;
    state.todayPending = toToday;
    if (!opts?.silent) {
      state.loading = true;
      setError(null);
      notify();
    }
    try {
      const [statusResult, timelineResult] = await Promise.allSettled([
        current.request<LogbookStatusPayload>("logbook.status", {}),
        current
          .request<LogbookTimelinePayload>("logbook.timeline", { day: requestedDay })
          .then((result) => {
            if (
              pinnedTimeline &&
              client === current &&
              generation === loadGeneration &&
              state.day === requestedDay
            ) {
              state.timeline = result;
              notify();
            }
            return result;
          }),
      ]);
      if (client !== current || generation !== loadGeneration || state.day !== requestedDay) {
        return;
      }
      if (statusResult.status === "rejected") {
        throw statusResult.reason;
      }
      if (timelineResult.status === "rejected") {
        throw timelineResult.reason;
      }
      const status =
        state.status !== statusAtStart && state.status ? state.status : statusResult.value;
      const timeline = timelineResult.value;
      state.status = status;
      if (!dayPinned && status.today !== state.day) {
        resetDay(status.today);
        const todayTimeline = await current.request<LogbookTimelinePayload>("logbook.timeline", {
          day: status.today,
        });
        if (client !== current || generation !== loadGeneration || state.day !== status.today) {
          return;
        }
        state.timeline = todayTimeline;
      } else {
        state.timeline = timeline;
      }
      setError(null);
    } catch (error) {
      if (opts?.silent && current.connected === false) {
        refreshWhenConnected();
      } else if (client === current && generation === loadGeneration) {
        setError(formatUiError(error));
      }
    } finally {
      if (client === current && generation === loadGeneration) {
        state.loading = false;
        state.todayPending = false;
        notify();
        drainRefresh();
      }
    }
  }

  function drainRefresh() {
    if (!backgroundRefreshQueued || state.loading || backgroundRefresh) {
      return;
    }
    backgroundRefreshQueued = false;
    void refreshSilently(true);
  }

  function refreshWhenConnected() {
    if (connectionRetry !== undefined) {
      return;
    }
    connectionRetry = setTimeout(() => {
      connectionRetry = undefined;
      if (document.visibilityState !== "hidden") {
        void refreshSilently(true);
      }
    }, 1000);
  }

  function refreshSilently(required = false): Promise<void> {
    if (!client) {
      return Promise.resolve();
    }
    if (client.connected === false) {
      refreshWhenConnected();
      return Promise.resolve();
    }
    if (state.loading || backgroundRefresh) {
      backgroundRefreshQueued ||= required;
      return backgroundRefresh ?? Promise.resolve();
    }
    const refresh = load({ silent: true });
    backgroundRefresh = refresh;
    void refresh.finally(() => {
      backgroundRefresh = null;
      drainRefresh();
    });
    return refresh;
  }

  function runAction(
    pending: PendingAction,
    run: (current: GatewayBrowserClient, isCurrent: () => boolean) => Promise<void>,
    settled?: () => void,
  ) {
    const current = client;
    if (!current || state[pending]) {
      return undefined;
    }
    const actionDay = dayLifetime;
    const routeLifetime = getRetired?.();
    const retainedStandup = state.standup !== null;
    const askDay = pending === "askLoading" ? actionDay : null;
    const standupDay = pending === "standupLoading" ? state.day : null;
    if (standupDay !== null) {
      pendingStandups.add(standupDay);
    }
    const isCurrent = () =>
      client === current &&
      (askDay === null || askDay === dayLifetime) &&
      (standupDay === null || standupDay === state.day);
    state[pending] = true;
    dismissActionToast(pending);
    if (errorOwner === pending) {
      setError(null, pending);
    }
    notify();
    return (async () => {
      try {
        await run(current, isCurrent);
      } catch (error) {
        if (
          isCurrent() &&
          getRetired?.() === routeLifetime &&
          (pending !== "standupLoading" || dayLifetime === actionDay)
        ) {
          if (pending === "askLoading" || (pending === "standupLoading" && retainedStandup)) {
            setError(formatUiError(error), pending);
          } else {
            if (pending === "analysisPending") {
              state.analysisError = null;
            }
            const title =
              pending === "capturePending"
                ? "logbook.actions.captureUnconfirmed"
                : pending === "analysisPending"
                  ? "logbook.actions.analysisUnconfirmed"
                  : "logbook.standup.unavailable";
            const toast = new AbortController();
            actionToasts.set(pending, toast);
            showToast({
              severity: "error",
              message: t(title),
              signal: toast.signal,
              description: error == null ? undefined : formatUiError(error) || undefined,
            });
          }
        }
      } finally {
        if (standupDay !== null) {
          pendingStandups.delete(standupDay);
        }
        if (isCurrent()) {
          state[pending] = false;
          notify();
          settled?.();
        }
      }
    })();
  }

  const poll = useVisiblePoll(POLL_INTERVAL_MS, () => void refreshSilently());
  onSettled(() => {
    if (client) {
      poll.start();
    }
    return () => {
      clearTimeout(connectionRetry);
      dayLifetime.resolve();
      for (const toast of actionToasts.values()) {
        toast.abort();
      }
      actionToasts.clear();
      poll.stop();
      client = null;
      backgroundRefreshQueued = false;
    };
  });
  return {
    get dayRetired() {
      return dayLifetime.promise;
    },
    reportError(error: unknown) {
      setError(formatUiError(error));
      notify();
    },
    get state() {
      return projection.read();
    },
    load,
    loadFrame(frameId: number): Promise<string | undefined> {
      const current = client;
      if (!current || state.framePreviewFailed.has(frameId)) {
        return Promise.resolve(undefined);
      }
      const preview = state.framePreviews.get(frameId);
      if (preview !== undefined) {
        return Promise.resolve(preview);
      }
      const pending = frameLoads.get(frameId);
      if (pending) {
        return pending;
      }
      const result = (async () => {
        try {
          const payload = await current.request<{ base64: string; format: string }>(
            "logbook.frame",
            {
              frameId,
            },
          );
          if (client !== current) {
            return undefined;
          }
          if (state.framePreviews.size >= FRAME_PREVIEW_CACHE_LIMIT) {
            const oldest = state.framePreviews.keys().next().value;
            if (oldest !== undefined) {
              state.framePreviews.delete(oldest);
            }
          }
          const src = `data:image/${payload.format};base64,${payload.base64}`;
          state.framePreviews.set(frameId, src);
          return src;
        } catch {
          if (client === current) {
            state.framePreviewFailed.add(frameId);
          }
          return undefined;
        } finally {
          if (client === current) {
            frameLoads.delete(frameId);
            notify();
          }
        }
      })();
      frameLoads.set(frameId, result);
      return result;
    },
    setCapturePaused(paused: boolean) {
      return runAction("capturePending", async (current, isCurrent) => {
        const status = await current.request<LogbookStatusPayload>("logbook.capture.set", {
          paused,
        });
        if (isCurrent()) {
          state.status = status;
        }
      });
    },
    analyze() {
      return runAction(
        "analysisPending",
        async (current, isCurrent) => {
          const result = await current.request<{ started: boolean; reason?: string }>(
            "logbook.analyze.now",
            {},
          );
          if (isCurrent()) {
            state.analysisError = result.started ? null : formatUiExternalText(result.reason);
          }
        },
        () => void refreshSilently(true),
      );
    },
    standup(refresh: boolean) {
      return runAction("standupLoading", async (current, isCurrent) => {
        const requestedDay = state.day;
        const standup = await current.request<{ day: string; text: string; updatedMs: number }>(
          "logbook.standup",
          { day: requestedDay, refresh },
        );
        if (isCurrent()) {
          state.standup = standup;
        }
      });
    },
    ask(input: string) {
      const question = input.trim();
      if (!question) {
        return undefined;
      }
      return runAction("askLoading", async (current, isCurrent) => {
        state.askAnswer = null;
        const requestedDay = state.day;
        const payload = await current.request<{ answer: string }>("logbook.ask", {
          day: requestedDay,
          question,
        });
        if (isCurrent()) {
          state.askAnswer = payload.answer;
        }
      });
    },
  };
}

export type LogbookModel = ReturnType<typeof createLogbook>;
