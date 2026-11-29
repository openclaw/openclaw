import type {
  ControlUiHost,
  ControlUiPanel,
  ControlUiRecoveryStorageV1,
} from "openclaw/plugin-sdk/control-ui";
import type { ResearchList, ResearchView } from "../api.js";

export type Scope = Parameters<ControlUiPanel["mount"]>[1]["props"];
export type Snapshot = {
  jobs: ResearchList["jobs"];
  /** null: an explicit selection was absent from the latest retained list. */
  job?: ResearchView | null;
  sessionId?: string;
  incarnation?: string;
  pending?: PendingStart;
  actionError?: string;
  selected?: string;
  loading: boolean;
  busy: boolean;
  offline: boolean;
  writable: boolean;
  error?: string;
};
export type PendingStart = { key: string; question: string; incarnation: string };

/** This cache belongs to one view lifetime, never the global session roster. */
export function createResearchClient(
  host: ControlUiHost,
  scope: Scope,
  signal: AbortSignal,
  selected: (incarnation: string) => string | undefined,
  select: (incarnation: string, id: string) => void,
) {
  let snapshot: Snapshot = {
    jobs: [],
    loading: true,
    busy: false,
    writable: host.connection.canWrite,
    offline: !host.connection.connected,
  };
  let generation = 0;
  let authorityEpoch = 0;
  let disposed = false;
  let trailing = false;
  let reading: Promise<void> | undefined;
  const listeners = new Set<(value: Snapshot) => void>();
  const storageKey = JSON.stringify(["pending-start.v1", scope.agentId ?? "", scope.sessionKey]);
  let pending: PendingStart | undefined;
  let retainedPending: PendingStart | undefined;
  let recoveryStorage: ControlUiRecoveryStorageV1 | undefined;
  let recoveryLoaded = false;
  // These pre-account keys have no provable owner. Delete them; never migrate their text.
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = sessionStorage.key(index);
      if (key?.startsWith("deep-research.pending:")) {
        sessionStorage.removeItem(key);
      }
    }
  } catch {
    /* Storage availability is checked before admitting a start. */
  }
  const requireRecoveryStorage = () => {
    recoveryStorage ??= host.recoveryStorage ?? undefined;
    if (!recoveryStorage) {
      throw new Error("Account-bound recovery storage is unavailable. Reconnect and retry.");
    }
    recoveryStorage.assertCurrent();
    return recoveryStorage;
  };
  const restorePending = () => {
    if (recoveryLoaded) {
      return;
    }
    const saved: unknown = JSON.parse(requireRecoveryStorage().getItem(storageKey) ?? "null");
    if (
      saved &&
      typeof saved === "object" &&
      "key" in saved &&
      typeof saved.key === "string" &&
      "question" in saved &&
      typeof saved.question === "string" &&
      "incarnation" in saved &&
      typeof saved.incarnation === "string"
    ) {
      retainedPending = {
        key: saved.key,
        question: saved.question,
        incarnation: saved.incarnation,
      };
    }
    recoveryLoaded = true;
  };
  const savePending = (value?: PendingStart) => {
    const storage = requireRecoveryStorage();
    if (value) {
      storage.setItem(storageKey, JSON.stringify(value));
    } else {
      storage.removeItem(storageKey);
    }
    pending = value;
    retainedPending = undefined;
  };
  const active = () => !disposed && !signal.aborted;
  const storageCurrent = () => {
    try {
      recoveryStorage?.assertCurrent();
      return true;
    } catch {
      return false;
    }
  };
  const current = (epoch: number) => active() && storageCurrent() && epoch === generation;
  const publish = (next: Partial<Snapshot>) => {
    if (!active()) {
      return;
    }
    snapshot = { ...snapshot, ...next, pending, writable: host.connection.canWrite };
    for (const listener of listeners) {
      listener(snapshot);
    }
  };
  const request = <T>(action: string, params: Record<string, unknown> = {}) =>
    host.request<T>(`deep-research.view.v1.${action}`, { ...scope, ...params });
  const clear = (error: string, retainRetry = false) => {
    generation++;
    authorityEpoch++;
    if (retainRetry) {
      retainedPending = pending ?? retainedPending;
      pending = undefined;
    } else {
      try {
        savePending();
      } catch {
        pending = undefined;
        retainedPending = undefined;
      }
    }
    publish({
      jobs: [],
      job: undefined,
      selected: undefined,
      sessionId: undefined,
      incarnation: undefined,
      loading: false,
      busy: false,
      error,
      actionError: undefined,
    });
  };
  async function refresh() {
    if (disposed || signal.aborted) {
      return;
    }
    if (!host.connection.connected) {
      generation++;
      authorityEpoch++;
      publish({ offline: true, loading: false });
      return;
    }
    if (!host.connection.canRead) {
      clear("Access unavailable. Private research has been cleared.");
      return;
    }
    if (reading) {
      trailing = true;
      return reading;
    }
    const epoch = ++generation;
    publish({ offline: false, loading: true });
    reading = (async () => {
      try {
        const list = await request<ResearchList>("list");
        if (!current(epoch)) {
          return;
        }
        restorePending();
        if (retainedPending) {
          savePending(
            retainedPending.incarnation === list.incarnation ? retainedPending : undefined,
          );
        }
        if (pending && pending.incarnation !== list.incarnation) {
          savePending();
        }
        const reset = snapshot.incarnation && snapshot.incarnation !== list.incarnation;
        if (reset) {
          authorityEpoch++;
          publish({ jobs: [], job: undefined, selected: undefined, actionError: undefined });
        }
        const choice = selected(list.incarnation);
        const entry = choice
          ? list.jobs.find((job) => job.jobId === choice)
          : (list.jobs.find((job) =>
              ["queued", "running", "paused", "submitting"].includes(job.state),
            ) ?? list.jobs[0]);
        const retained = entry && snapshot.job?.jobId === entry.jobId ? snapshot.job : undefined;
        publish({
          jobs: list.jobs,
          sessionId: list.sessionId,
          incarnation: list.incarnation,
          selected: choice ?? entry?.jobId,
          error: undefined,
          job: choice && !entry ? null : retained,
        });
        if (entry) {
          const reply = await request<{
            sessionId: string;
            incarnation: string;
            job: ResearchView;
          }>("read", {
            jobId: entry.jobId,
          });
          if (!current(epoch)) {
            return;
          }
          if (reply.incarnation !== list.incarnation) {
            clear("Conversation changed. Refresh research.");
            return;
          }
          publish({ job: reply.job });
        }
      } catch (error) {
        if (current(epoch)) {
          if (!host.connection.connected) {
            publish({ offline: true });
          } else {
            clear(
              error instanceof Error ? error.message : "Research access unavailable.",
              !(
                error &&
                typeof error === "object" &&
                "code" in error &&
                error.code === "FORBIDDEN"
              ),
            );
          }
        }
      } finally {
        if (current(epoch)) {
          publish({ loading: false });
        }
      }
    })();
    await reading;
    reading = undefined;
    if (trailing) {
      trailing = false;
      void refresh();
    }
  }
  const mutate = async (action: "start" | "cancel" | "resume", question?: string) => {
    if (
      snapshot.busy ||
      !snapshot.incarnation ||
      snapshot.offline ||
      !host.connection.canWrite ||
      !host.connection.connected
    ) {
      return;
    }
    const jobId = snapshot.job?.jobId;
    if (action !== "start" && !jobId) {
      return;
    }
    const epoch = authorityEpoch;
    const incarnation = snapshot.incarnation;
    if (action === "start") {
      try {
        restorePending();
        requireRecoveryStorage();
        if (!pending) {
          savePending({
            key: Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) =>
              value.toString(16).padStart(2, "0"),
            ).join(""),
            question: question!.trim(),
            incarnation,
          });
        }
      } catch {
        publish({ actionError: "Could not retain a request key. No work was started." });
        return;
      }
      // An uncertain acceptance must be retried with the exact original request.
      if (pending!.question !== question!.trim()) {
        publish({ actionError: "Resolve the pending start before changing the question." });
        return;
      }
    }
    generation++;
    publish({ busy: true, actionError: undefined });
    try {
      const reply = await request<{ sessionId: string; incarnation: string; job: ResearchView }>(
        action,
        action === "start"
          ? { incarnation, idempotencyKey: pending!.key, request: { question: pending!.question } }
          : { incarnation, jobId },
      );
      if (
        !active() ||
        !storageCurrent() ||
        !host.connection.connected ||
        epoch !== authorityEpoch
      ) {
        return;
      }
      if (reply.incarnation !== incarnation || snapshot.incarnation !== incarnation) {
        clear("Conversation changed. Refresh research.");
        return;
      }
      if (action === "start") {
        savePending();
      }
      // An acknowledgement supersedes reads started before it settled.
      generation++;
      select(incarnation, reply.job.jobId);
      publish({ selected: reply.job.jobId, job: reply.job });
    } catch (error) {
      if (active() && storageCurrent() && epoch === authorityEpoch) {
        const rejected =
          error &&
          typeof error === "object" &&
          "details" in error &&
          error.details &&
          typeof error.details === "object" &&
          "code" in error.details &&
          error.details.code === "RESEARCH_START_REJECTED";
        if (rejected && action === "start") {
          savePending();
        }
        publish({
          actionError:
            action === "start" && !rejected
              ? "Start outcome uncertain. Retry the same question with the retained request key."
              : error instanceof Error
                ? error.message
                : "Research action failed.",
        });
      }
    } finally {
      if (active()) {
        publish({ busy: false });
        await refresh();
      }
    }
  };
  let connected = host.connection.connected;
  let readable = host.connection.canRead;
  const stopHost = host.subscribe(() => {
    const readRestored = !readable && host.connection.canRead;
    readable = host.connection.canRead;
    if (!host.connection.connected) {
      if (connected) {
        connected = false;
        void refresh();
      }
      return;
    }
    if (!host.connection.canRead) {
      clear("Access unavailable. Private research has been cleared.");
      return;
    }
    if (snapshot.writable !== host.connection.canWrite) {
      publish({});
    }
    if (connected !== host.connection.connected || readRestored) {
      connected = host.connection.connected;
      void refresh();
    }
  });
  const stopEvent = host.onEvent("plugin.deep-research.changed", () => {
    void refresh();
  });
  // Reset/access changes do not require a research write; reauthorize on native session invalidations.
  const stopSessions = host.onEvent("sessions.changed", () => {
    void refresh();
  });
  return {
    read: () => snapshot,
    pending: () => pending,
    subscribe(listener: (value: Snapshot) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    async choose(id: string) {
      if (!snapshot.incarnation) {
        return;
      }
      generation++;
      select(snapshot.incarnation, id);
      publish({ selected: id, job: undefined });
      await refresh();
    },
    mutate,
    dispose() {
      disposed = true;
      generation++;
      listeners.clear();
      stopHost();
      stopEvent();
      stopSessions();
    },
  };
}
