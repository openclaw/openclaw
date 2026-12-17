import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createStore, onCleanup } from "solid-js";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../../api/gateway.ts";
import type { ApplicationGateway } from "../../../app/gateway.ts";
import { focusComposerInput, readComposerEditor } from "../../../lib/composer-input.ts";
import { areUiLiveSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";

type ComposerPredictionSource = {
  gateway: Pick<ApplicationGateway, "subscribeEvents">;
  client: GatewayBrowserClient;
  sessionKey: string;
  sessionId: string | null;
  enabled: boolean;
  eligible: boolean;
  idle: boolean;
};

export function createComposerPrediction(read: () => ComposerPredictionSource | null) {
  const [state, setState] = createStore<{ text: string | null }>({ text: null });
  let source: ComposerPredictionSource | null = null;
  let unsubscribe: (() => void) | null = null;
  let request: AbortController | null = null;
  let pendingRunId: string | null = null;
  let lastRunId: string | null = null;

  function sync(next: ComposerPredictionSource | null) {
    const scopeChanged = !sameScope(next, source);
    const enabled = next?.enabled && next.eligible;
    if (scopeChanged) {
      lastRunId = null;
    }
    if (scopeChanged || !enabled) {
      unsubscribe?.();
      unsubscribe = null;
      dismiss();
    }
    source = next;
    if (!enabled) {
      return;
    }
    unsubscribe ??= next.gateway.subscribeEvents(handleEvent);
    if (!next.idle) {
      setState((draft) => {
        if (draft.text !== null || request) {
          cancelRequest();
          draft.text = null;
        }
      });
      return;
    }
    if (pendingRunId) {
      const runId = pendingRunId;
      pendingRunId = null;
      void predict(next, runId);
    }
  }

  function cancelRequest() {
    pendingRunId = null;
    request?.abort();
    request = null;
  }

  function dismiss(): string | null {
    cancelRequest();
    let previous: string | null = null;
    setState((draft) => {
      previous = draft.text;
      draft.text = null;
    });
    return previous;
  }

  function take(): string | null {
    const current = read();
    const text = dismiss();
    return current?.enabled && current.eligible && current.idle && sameScope(current, source)
      ? text
      : null;
  }

  function acceptInto(target: HTMLTextAreaElement | null) {
    const text = target && !target.value ? take() : null;
    if (!target || !text) {
      return;
    }
    focusComposerInput(target, { preventScroll: true });
    const editor = readComposerEditor(target);
    if (editor) {
      editor.replace(text, 0, 0);
      return;
    }
    if (!target.ownerDocument.execCommand?.("insertText", false, text)) {
      target.setRangeText(text, 0, 0, "end");
      target.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }),
      );
    }
  }

  onCleanup(() => {
    unsubscribe?.();
    cancelRequest();
  });

  function sameScope(
    left: ComposerPredictionSource | null,
    right: ComposerPredictionSource | null,
  ) {
    return (
      left?.gateway === right?.gateway &&
      left?.client === right?.client &&
      left?.sessionKey === right?.sessionKey &&
      left?.sessionId === right?.sessionId
    );
  }

  function handleEvent(event: GatewayEventFrame) {
    const current = read();
    const payload = event.payload;
    if (
      !current?.enabled ||
      !current.eligible ||
      !isRecord(payload) ||
      typeof payload.sessionKey !== "string" ||
      !areUiLiveSessionKeysEquivalent(current.sessionKey, payload.sessionKey)
    ) {
      return;
    }
    if (
      event.event === "session.message" &&
      isRecord(payload.message) &&
      payload.message.role === "user"
    ) {
      dismiss();
      return;
    }
    if (event.event !== "chat") {
      return;
    }
    if (payload.state !== "final") {
      dismiss();
      return;
    }
    if (
      typeof payload.runId !== "string" ||
      payload.runId.startsWith("inject-") ||
      payload.runId === lastRunId
    ) {
      return;
    }
    dismiss();
    lastRunId = payload.runId;
    pendingRunId = payload.runId;
    sync(current);
  }

  async function predict(origin: ComposerPredictionSource, runId: string) {
    const pending = new AbortController();
    request = pending;
    try {
      const result = await origin.client.request<{ text: string | null }>(
        "chat.predict",
        {
          sessionKey: origin.sessionKey,
          runId,
        },
        { signal: pending.signal },
      );
      const current = read();
      if (
        request !== pending ||
        pending.signal.aborted ||
        !sameScope(origin, current) ||
        !current?.enabled ||
        !current.eligible ||
        !current.idle
      ) {
        return;
      }
      setState((draft) => {
        draft.text = result.text?.trim() || null;
      });
    } catch {
    } finally {
      if (request === pending) {
        request = null;
      }
    }
  }

  return {
    get text() {
      return state.text;
    },
    sync,
    dismiss,
    acceptInto,
  };
}

export type ComposerPrediction = ReturnType<typeof createComposerPrediction>;
