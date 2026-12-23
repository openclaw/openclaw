import { createStore } from "solid-js";
import type { ControlUiComposerHandle } from "../../../../src/plugin-sdk/control-ui.js";
import { focusComposerInput, readComposerEditor } from "../composer-input.ts";
import { formatUiError } from "../format-error.ts";
import { t } from "../reactive/i18n.ts";
import { listen } from "../reactive/listener.ts";

export type ComposerActionDraft = {
  draft: string;
  getDraft?: () => string;
  hasAttachments: () => boolean;
  onDraftChange: (next: string) => void;
};

type ComposerProposalOutcome = "accepted" | "dismissed";
type ComposerTaskStep = { label: string; state: "running" | "done" | "failed" };

type ComposerTaskCard =
  | {
      kind: "working";
      title: string;
      startedAt: number;
      steps: readonly ComposerTaskStep[];
      summary: string | null;
      actionKey: string | null;
    }
  | { kind: "proposal"; title: string; text: string }
  | { kind: "failed"; title: string; message: string; retry: (() => void) | null };

type Current = {
  id: number;
  phase: ComposerTaskCard["kind"];
  cancel: AbortController;
  resolve: ((outcome: ComposerProposalOutcome) => void) | null;
};

export function createComposerTasks(pane: {
  readonly taskPresenters: number;
  readonly composerComposing: boolean;
  readonly composerTextarea: HTMLTextAreaElement | null;
  readonly sendDraft: (() => boolean) | null;
}) {
  const presented = () => pane.taskPresenters > 0;
  const [state, setState] = createStore<{
    card: ComposerTaskCard | null;
    accepted: { title: string } | null;
  }>({ card: null, accepted: null });
  let current: Current | null = null;
  let nextId = 0;
  let written = "";

  function settle(outcome: ComposerProposalOutcome = "dismissed") {
    const ending = current;
    current = null;
    setState((draft) => {
      draft.card = null;
    });
    ending?.resolve?.(outcome);
    if (ending?.phase === "working") {
      ending.cancel.abort();
    }
  }

  function start(options: {
    title: string;
    startedAt?: number;
    signal: AbortSignal;
    actionKey?: string;
    retry?: () => void;
  }) {
    options.signal.throwIfAborted();
    if (!presented()) {
      throw new Error(t("chat.composer.proposal.unavailable"));
    }
    settle();
    const id = ++nextId;
    const cancel = new AbortController();
    current = { id, phase: "working", cancel, resolve: null };
    const live = () => current?.id === id;
    const signal = AbortSignal.any([options.signal, cancel.signal]);
    listen(signal, "abort", () => live() && settle(), { once: true });
    setState((draft) => {
      draft.card = {
        kind: "working",
        title: options.title,
        startedAt: options.startedAt ?? Date.now(),
        steps: [],
        summary: null,
        actionKey: options.actionKey ?? null,
      };
      draft.accepted = null;
    });
    return {
      signal,
      update(progress: { steps?: readonly ComposerTaskStep[]; summary?: string }) {
        if (!live()) {
          return;
        }
        setState((draft) => {
          if (draft.card?.kind === "working") {
            if (progress.steps) {
              draft.card.steps = progress.steps.map((step) => ({
                label: step.label,
                state: step.state,
              }));
            }
            if (progress.summary !== undefined) {
              draft.card.summary = progress.summary || null;
            }
          }
        });
      },
      propose(
        text: string,
        proposal: { title: string; insert?: boolean; send?: boolean },
      ): Promise<ComposerProposalOutcome> {
        if (!live()) {
          return Promise.resolve("dismissed");
        }
        const { promise, resolve } = Promise.withResolvers<ComposerProposalOutcome>();
        current!.resolve = resolve;
        current!.phase = "proposal";
        const target =
          (proposal.insert || proposal.send) && !pane.composerComposing
            ? pane.composerTextarea
            : null;
        if (target && writable(target)) {
          apply(target, text, proposal.title);
          if (proposal.send) {
            pane.sendDraft?.();
          }
        } else {
          setState((draft) => {
            draft.card = { kind: "proposal", title: proposal.title, text };
          });
        }
        return promise;
      },
      fail(message: string): boolean {
        if (!live()) {
          return false;
        }
        current!.phase = "failed";
        setState((draft) => {
          draft.card = {
            kind: "failed",
            title: options.title,
            message,
            retry: options.retry ?? null,
          };
        });
        return true;
      },
    };
  }

  function offer(
    text: string,
    proposal: { title: string; insert?: boolean; send?: boolean },
    signal: AbortSignal,
  ) {
    return start({ title: proposal.title, signal }).propose(text, proposal);
  }

  async function runPluginAction(options: {
    composer: ComposerActionDraft;
    actionKey: string;
    signal: AbortSignal;
    retry?: () => void;
    isCurrent?: () => boolean;
    invoke: (handle: ControlUiComposerHandle) => void | Promise<void>;
    check: () => void;
  }): Promise<void> {
    const { composer, actionKey, signal, retry } = options;
    const checkComposer = () => {
      if (signal.aborted || options.isCurrent?.() === false) {
        throw new Error("This plugin UI view has ended.");
      }
    };
    let latest: ReturnType<typeof start> | undefined;
    try {
      await options.invoke({
        get draft() {
          checkComposer();
          return composer.getDraft?.() ?? composer.draft;
        },
        get hasAttachments() {
          checkComposer();
          return composer.hasAttachments();
        },
        setDraft(text) {
          checkComposer();
          composer.onDraftChange(text);
        },
        startTask({ title, startedAt }) {
          checkComposer();
          latest = start({ title, startedAt, signal, actionKey, retry });
          return latest;
        },
        async propose(text, proposal) {
          checkComposer();
          return offer(text, proposal, signal);
        },
      });
    } catch (error) {
      if (!latest) {
        throw error;
      }
      if (latest.signal.aborted) {
        return;
      }
      if (!latest.fail(formatUiError(error))) {
        throw error;
      }
    }
    options.check();
  }

  function writable(target: HTMLTextAreaElement) {
    return !target.readOnly && !target.disabled;
  }

  function apply(target: HTMLTextAreaElement, text: string, title: string) {
    settle("accepted");
    replaceDraft(target, text);
    written = text;
    setState((draft) => {
      draft.accepted = { title };
    });
  }

  function accept(target: HTMLTextAreaElement | null) {
    const card = state.card;
    if (!target || !writable(target) || card?.kind !== "proposal") {
      return false;
    }
    apply(target, card.text, card.title);
    return true;
  }

  function undo(target: HTMLTextAreaElement | null) {
    if (!target || target.readOnly || target.disabled || !state.accepted) {
      return;
    }
    clearAccepted();
    focusComposerInput(target, { preventScroll: true });
    const editor = readComposerEditor(target);
    if (editor) {
      editor.undo();
    } else {
      target.ownerDocument.execCommand?.("undo");
    }
  }

  function clearAccepted() {
    if (state.accepted) {
      setState((draft) => {
        draft.accepted = null;
      });
    }
  }

  return {
    get announcement() {
      const card = state.card;
      if (card?.kind === "working") {
        return t("chat.composer.task.working", { title: card.title });
      }
      if (card?.kind === "proposal") {
        return t("chat.composer.proposal.available", { title: card.title });
      }
      return card?.kind === "failed" ? t("chat.composer.task.failed", { title: card.title }) : "";
    },
    get card() {
      return state.card;
    },
    get accepted() {
      return state.accepted;
    },
    start,
    offer,
    runPluginAction,
    accept,
    dismiss: () => {
      settle();
      clearAccepted();
    },
    cancel: () => settle(),
    report(title: string, message: string): boolean {
      if (!presented() || current || state.accepted) {
        return false;
      }
      setState((draft) => {
        draft.card = { kind: "failed", title, message, retry: null };
      });
      return true;
    },
    retry() {
      const card = state.card;
      if (card?.kind === "failed" && card.retry) {
        const retry = card.retry;
        settle();
        retry();
      }
    },
    undo,
    clearAccepted,
    syncDraft(draft: string) {
      if (state.accepted && draft !== written) {
        clearAccepted();
      }
    },
  };
}

function replaceDraft(target: HTMLTextAreaElement, text: string) {
  focusComposerInput(target, { preventScroll: true });
  const editor = readComposerEditor(target);
  if (editor) {
    editor.replaceAll(text);
    return;
  }
  target.setSelectionRange(0, target.value.length);
  if (!target.ownerDocument.execCommand?.("insertText", false, text)) {
    target.setRangeText(text, 0, target.value.length, "end");
    target.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }),
    );
  }
}

export type ComposerTasks = ReturnType<typeof createComposerTasks>;
