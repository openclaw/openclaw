import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SessionObserverDigest } from "../../packages/gateway-protocol/src/schema/sessions.js";
import { sanitizeProgressStatusText } from "../channels/progress-draft-status-text.js";
import { stripMarkdown } from "../shared/text/strip-markdown.js";
import type { SessionObserverEvent } from "./session-observer-contract.js";
import type { SessionObserverState } from "./session-observer-model.js";

const PREAMBLE_HEADLINE_MAX_CHARS = 120;
const PREAMBLE_PUBLISH_INTERVAL_MS = 2_000;

type PreambleEntry = {
  itemId?: string;
  complete: boolean;
  headline: string;
  lastPublishedAt: number;
  published: boolean;
  timer?: ReturnType<typeof setTimeout>;
  updatedAt: number;
};

export function createSessionObserverPreamblePublisher(params: {
  isCurrent: (state: SessionObserverState) => boolean;
  preparePublication?: (state: SessionObserverState, publish: () => void) => void | Promise<void>;
  broadcast: (state: SessionObserverState, digest: SessionObserverDigest) => void;
  persist: (state: SessionObserverState, digest: SessionObserverDigest) => void;
}) {
  const entries = new Map<SessionObserverState, PreambleEntry>();

  const clear = (state: SessionObserverState): void => {
    const entry = entries.get(state);
    clearTimeout(entry?.timer);
    entries.delete(state);
  };

  const publishPrepared = (state: SessionObserverState, entry: PreambleEntry): void => {
    entry.timer = undefined;
    if (entries.get(state) !== entry) {
      return;
    }
    if (!params.isCurrent(state)) {
      clear(state);
      return;
    }
    const saveCompleted = (digest: SessionObserverDigest) => {
      if (entry.complete) {
        entry.complete = false;
        state.lastCompletedPreamble = { itemId: entry.itemId, headline: entry.headline };
        params.persist(state, digest);
      }
    };
    const previous = state.previousDigest;
    if (previous?.runId === state.runId && previous.headline === entry.headline) {
      saveCompleted(previous);
      clear(state);
      return;
    }
    state.revision += 1;
    const digest: SessionObserverDigest = {
      sessionKey: state.sessionKey,
      agentId: state.agentId,
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      ...(state.lifecycleRevision ? { lifecycleRevision: state.lifecycleRevision } : {}),
      runId: state.runId,
      revision: state.revision,
      updatedAt: Math.max(entry.updatedAt, (previous?.updatedAt ?? -1) + 1),
      headline: entry.headline,
      health:
        previous?.runId === state.runId &&
        previous.health !== "done" &&
        previous.health !== "failed"
          ? previous.health
          : "on-track",
      ...(state.planProgress ? { planProgress: state.planProgress } : {}),
    };
    state.previousDigest = digest;
    entry.lastPublishedAt = Date.now();
    entry.published = true;
    params.broadcast(state, digest);
    saveCompleted(digest);
  };
  const publish = (state: SessionObserverState, entry: PreambleEntry): void | Promise<void> => {
    if (params.preparePublication) {
      return params.preparePublication(state, () => publishPrepared(state, entry));
    }
    publishPrepared(state, entry);
  };

  return {
    handle(state: SessionObserverState, event: SessionObserverEvent): boolean | Promise<boolean> {
      if (event.stream !== "item" || event.data.kind !== "preamble") {
        return false;
      }
      const progressText = event.data.progressText;
      if (typeof progressText !== "string") {
        return true;
      }
      const sanitized = sanitizeProgressStatusText(progressText);
      if (!sanitized) {
        return true;
      }
      const normalized = stripMarkdown(sanitized, { linkStyle: "label" })
        .replace(/\s+/gu, " ")
        .trim();
      const headline = truncateUtf16Safe(normalized, PREAMBLE_HEADLINE_MAX_CHARS);
      if (!headline) {
        return true;
      }
      const existing = entries.get(state);
      const ending = event.data.phase === "end";
      const itemId = typeof event.data.itemId === "string" ? event.data.itemId : undefined;
      const last = state.lastCompletedPreamble;
      if (event.data.phase === "update" && !itemId && !last?.itemId) {
        state.lastCompletedPreamble = undefined;
      } else if (last?.headline === headline && last.itemId === itemId) {
        return true;
      }
      if (
        !existing &&
        !last &&
        event.data.phase === undefined &&
        state.previousDigest?.runId === state.runId &&
        state.previousDigest.headline === headline
      ) {
        state.lastCompletedPreamble = { itemId, headline };
        return true;
      }
      const entry = existing ?? {
        complete: false,
        headline: "",
        lastPublishedAt: 0,
        published: false,
        updatedAt: event.ts,
      };
      entry.itemId = itemId;
      entry.complete = ending || event.data.phase === undefined;
      entry.headline = headline;
      entry.updatedAt = event.ts;
      entries.set(state, entry);

      const elapsed = Date.now() - entry.lastPublishedAt;
      if (ending || !entry.published || elapsed >= PREAMBLE_PUBLISH_INTERVAL_MS) {
        clearTimeout(entry.timer);
        const pending = publish(state, entry);
        if (pending) {
          return pending.then(() => true);
        }
      } else if (!entry.timer) {
        entry.timer = setTimeout(() => {
          void publish(state, entry);
        }, PREAMBLE_PUBLISH_INTERVAL_MS - elapsed).unref();
      }
      return true;
    },
    flush(state: SessionObserverState): void | Promise<void> {
      const entry = entries.get(state);
      if (entry) {
        clearTimeout(entry.timer);
        return publish(state, entry);
      }
    },
    clear,
    dispose(): void {
      for (const state of entries.keys()) {
        clear(state);
      }
    },
  };
}
