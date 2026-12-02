import type { SessionObserverDigest } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import type { GatewayEventFrame } from "../api/gateway.ts";
import { clampText } from "../lib/format.ts";
import { pickFreshestObserverDigest } from "../lib/observer-digest.ts";
import {
  isSessionNarrationEvent,
  isSessionObserverDigest,
} from "../lib/protocol-validators.generated/activity.js";
import type { SidebarNarrationSubscriptions } from "./app-sidebar-narration-subscriptions.ts";
import { sidebarNarrationPayload, type SidebarToolActivity } from "./app-sidebar-session-types.ts";

type RecordEvent = (record: Record<string, unknown>, key: string) => void;
type NarrationPresentation = {
  chat: RecordEvent;
  agent: RecordEvent;
  digest: (key: string, text: string) => void;
  clearStream: (key: string) => void;
};

export function newestSidebarNarrationSentence(paragraph: string): string {
  const fragments = paragraph.match(/[^.!?…]+(?:[.!?…]+(?=\s|$)|$)/g);
  return clampText(fragments?.map((fragment) => fragment.trim()).findLast(Boolean) ?? paragraph);
}

export function createSidebarNarrationState(subscriptions: SidebarNarrationSubscriptions) {
  const listeners = createChangeListeners();
  const notify = listeners.publish;
  const runIds = new Map<string, string>();
  let lines = new Map<string, string>();
  let observerDigests = new Map<string, SessionObserverDigest>();
  let tools = new Map<string, SidebarToolActivity>();
  let presentation: NarrationPresentation | undefined;

  function handleEvent(event: GatewayEventFrame): void {
    const record = sidebarNarrationPayload(event);
    const key = subscriptions.matchingDesiredKey(record?.sessionKey, record?.agentId);
    if (!record || !key) {
      return;
    }
    if (event.event === "session.narration") {
      if (!isSessionNarrationEvent(record)) {
        return;
      }
      observeRun(key, record.runId);
      if (!observerDigests.has(key)) {
        if (presentation) {
          presentation.digest(key, record.text);
        } else {
          // Only the Gateway's sanitized snapshot can take this path. Plain prose
          // needs no markup, directive or heartbeat processing; defer everything else.
          const text = record.text.trim();
          setLine(
            key,
            /^[\p{L}][\p{L}\p{M}\p{N} ,:;'’“”"!?….—-]*$/u.test(text)
              ? newestSidebarNarrationSentence(text.replace(/ +/g, " "))
              : "",
          );
        }
      }
    } else if (event.event === "session.observer") {
      handleObserverEvent(record, key);
    } else if (event.event === "chat") {
      observeRun(key, record.runId);
      if (!observerDigests.has(key)) {
        if (presentation) {
          presentation.chat(record, key);
        } else if (record.replace === true) {
          // Never show an old snapshot over a replacement that still needs its parser.
          setLine(key, "");
        }
      }
    } else if (record.stream === "lifecycle") {
      observeRun(key, record.runId);
    } else {
      presentation?.agent(record, key);
    }
  }

  function handleObserverEvent(record: Record<string, unknown>, key: string): void {
    const runId = typeof record.runId === "string" ? record.runId.trim() : "";
    if (!runId) {
      return;
    }
    const digest = { ...record, runId };
    if (!isSessionObserverDigest(digest)) {
      return;
    }
    observeRun(key, runId);
    const previous = observerDigests.get(key);
    if (previous && pickFreshestObserverDigest(previous, digest) === previous) {
      return;
    }
    presentation?.clearStream(key);
    setLine(key, "");
    observerDigests = new Map(observerDigests).set(key, digest);
    notify();
  }

  function observeRun(key: string, runIdValue: unknown): void {
    const runId = typeof runIdValue === "string" ? runIdValue.trim() : "";
    if (!runId) {
      return;
    }
    const previousRunId = runIds.get(key);
    if (previousRunId && previousRunId !== runId) {
      clearLine(key);
    }
    runIds.set(key, runId);
  }

  function setLine(key: string, line: string): void {
    // A full visible buffer that normalizes to nothing retracts the prior line.
    const changed = line ? lines.get(key) !== line : lines.has(key);
    if (!changed) {
      return;
    }
    lines = new Map(lines);
    if (line) {
      lines.set(key, line);
    } else {
      lines.delete(key);
    }
    notify();
  }

  function clearLine(key: string): void {
    presentation?.clearStream(key);
    setLine(key, "");
    runIds.delete(key);
    if (tools.has(key)) {
      tools = new Map(tools);
      tools.delete(key);
      notify();
    }
    if (observerDigests.has(key)) {
      observerDigests = new Map(observerDigests);
      observerDigests.delete(key);
      notify();
    }
  }

  return {
    read: () => ({ lines, observerDigests, tools, runIds }),
    subscribe: listeners.subscribe,
    handleEvent,
    clearLine,
    setLine,
    observeRun,
    setTools(next: Map<string, SidebarToolActivity>) {
      tools = next;
      notify();
    },
    attach(value: NarrationPresentation) {
      presentation = value;
    },
  };
}
