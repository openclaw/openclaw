import { readOfflineStorageScope } from "../../app/boot-record.ts";
import type { ApplicationContext } from "../../app/context.ts";
import {
  composerInputHasFocus,
  selectComposerInput,
  syncComposerInput,
} from "../../lib/composer-input.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import type { ChatComposerState } from "./components/chat-composer-types.ts";

export type RetainedSelection = { value: string; start: number; end: number };

export type SidebarBinding = { draft: SidebarDraft; flush: () => void };

export type SidebarInsertion = (
  prefix: string,
  edit?: { original: string; value: string },
) => number | undefined;

type Selection = Pick<
  HTMLTextAreaElement,
  "selectionStart" | "selectionEnd" | "selectionDirection"
>;

function selection(input: HTMLTextAreaElement, offset = 0): Selection {
  return {
    selectionStart: input.selectionStart + offset,
    selectionEnd: input.selectionEnd + offset,
    selectionDirection: input.selectionDirection,
  };
}

/** A dropped compositionend on blur or retirement cancels only the marked text. */
function sidebarComposition(input: HTMLTextAreaElement) {
  let pending: Promise<void> | undefined;
  let finish: ((cancel: boolean) => void) | undefined;
  function start() {
    if (pending) {
      return;
    }
    const { value, selectionStart, selectionEnd, selectionDirection } = input;
    const { promise, resolve } = Promise.withResolvers<void>();
    pending = promise;
    finish = (cancel) => {
      finish = undefined;
      pending = undefined;
      if (cancel) {
        input.value = value;
        input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
        syncComposerInput(input);
      }
      resolve();
    };
  }
  return {
    get pending() {
      return pending;
    },
    start,
    commit: () => finish?.(false),
    cancel: () => finish?.(true),
  };
}

/** Only the temporary textarea has no composer lifecycle of its own. */
export function watchSidebarComposition(input: HTMLTextAreaElement) {
  const composition = sidebarComposition(input);
  const start = listen(input, "compositionstart", composition.start);
  let edited = false;
  const change = listen(input, "input", (event) => {
    if (!composition.pending && !(event instanceof InputEvent && event.isComposing)) {
      // An intentional edit can end with an empty value (type, then erase).
      edited = true;
    }
  });
  const end = listen(input, "compositionend", (event) => {
    if (!event.data) {
      composition.cancel();
      return;
    }
    edited = true;
    composition.commit();
  });
  const blur = listen(input, "blur", composition.cancel);
  return {
    get pending() {
      return composition.pending;
    },
    get edited() {
      return edited;
    },
    stop() {
      change();
      start();
      end();
      blur();
      composition.cancel();
    },
  };
}

/** A sidebar click owns edits, not a second persisted draft. Only an admitted
 * pane can supply the saved contents, attachment version and write revision. */
export class SidebarDraft {
  private readonly current: () => boolean;
  private prefix = "";
  private caret?: Selection;
  private direct?: { initial: string; value: string; caret: Selection };
  private composition?: ReturnType<typeof sidebarComposition>;
  private stop?: () => void;

  constructor(
    readonly paneId: string,
    readonly sessionKey: string,
    readonly agentId: string | undefined,
    private readonly context: () => ApplicationContext | undefined,
  ) {
    const owner = context();
    const { client, hello } = owner?.gateway.snapshot ?? {};
    const recovery = readOfflineStorageScope({ client });
    this.current = () =>
      context() === owner &&
      owner?.gateway.snapshot.client === client &&
      owner?.gateway.snapshot.hello === hello &&
      readOfflineStorageScope({ client }) === recovery;
  }

  /** Resume only the accepted text and selection, never an old editor or IME. */
  resume(): SidebarDraft {
    const next = new SidebarDraft(this.paneId, this.sessionKey, this.agentId, this.context);
    next.prefix = this.prefix;
    next.caret = this.caret;
    next.direct = this.direct && { ...this.direct };
    return next;
  }

  matches(paneId: string, key: string, agentId?: string): boolean {
    return (
      this.paneId === paneId &&
      this.agentId === agentId &&
      areUiSessionKeysEquivalent(this.sessionKey, key) &&
      this.current()
    );
  }

  get bound(): boolean {
    return Boolean(this.stop);
  }

  get composing() {
    return this.composition?.pending;
  }

  get edited(): boolean {
    return Boolean(this.prefix || this.direct);
  }

  isCurrent(): boolean {
    return this.current();
  }

  append(field: HTMLTextAreaElement, retained?: RetainedSelection): void {
    // An empty editor has no tab text to replace. Keep temporary typing as
    // a prefix until a tab paint or direct input supplies the editable part.
    const tab = retained?.value ? retained : undefined;
    const value = this.direct?.value ?? tab?.value ?? this.prefix;
    const caret = this.direct?.caret ?? this.caret;
    const start = caret?.selectionStart ?? tab?.start ?? value.length;
    const end = caret?.selectionEnd ?? tab?.end ?? start;
    const next = value.slice(0, start) + field.value + value.slice(end);
    const initial = this.direct?.initial ?? tab?.value;
    if (initial !== undefined) {
      this.direct = { initial, value: next, caret: selection(field, start) };
    } else {
      this.prefix = next;
      this.caret = selection(field, start);
    }
  }

  /** Keep one editable result across suspension. Never persist a provisional
   * input event: that would invalidate the durable read, including its files. */
  bind(
    composer: Pick<ChatComposerState, "composerTextarea" | "sidebarInput">,
    flush: () => void,
    committed?: () => string,
  ): void {
    const input = composer.composerTextarea;
    if (!input) {
      return;
    }
    let initial = this.direct?.initial ?? input.value;
    let displayed = this.direct;
    const paint = () => {
      if (!this.direct) {
        return;
      }
      displayed = this.direct;
      const { value, caret } = displayed;
      input.value = value;
      selectComposerInput(
        input,
        caret.selectionStart,
        caret.selectionEnd,
        caret.selectionDirection,
      );
    };
    paint();
    const composition = sidebarComposition(input);
    this.composition = composition;
    const prependBaseline = (value: string, caret: Selection) => ({
      initial,
      value: initial + value,
      caret: {
        ...caret,
        selectionStart: initial.length + caret.selectionStart,
        selectionEnd: initial.length + caret.selectionEnd,
      },
    });
    // Once focus moves from the temporary field, edit the resumed selection
    // or the end of the painted tab draft, not a stale copy of either value.
    const takeOver = () => {
      if (!this.current() || composition.pending) {
        return;
      }
      if (!this.direct) {
        initial = input.value;
      }
      const previous = this.direct;
      flush();
      if (!this.direct && this.prefix && this.caret) {
        this.direct = prependBaseline(this.prefix, this.caret);
        this.prefix = "";
        this.caret = undefined;
      }
      // Replacing a selection with identical text still moves the caret.
      if (previous !== this.direct) {
        paint();
      }
    };
    // Tab hydration can paint after bind. Snapshot what the user actually
    // edits, then keep that baseline across later input and rebindings.
    const rememberBaseline = () => {
      if (this.direct && this.direct !== displayed && !composition.pending) {
        paint();
      } else if (!this.direct && !composition.pending) {
        initial = input.value;
        if (initial && composerInputHasFocus(input)) {
          takeOver();
        }
      }
    };
    const binding = {
      value: (next: string) => {
        // Focus can precede the first controlled tab paint. Rebase the live
        // edit once, before the controlled write resets the native selection.
        if (
          next &&
          displayed &&
          displayed === this.direct &&
          !initial &&
          !composition.pending &&
          this.current()
        ) {
          initial = next;
          this.direct = prependBaseline(displayed.value, selection(input));
        }
        return this.direct?.value;
      },
      rememberBaseline,
      startComposition: () => {
        rememberBaseline();
        composition.start();
      },
      cancelComposition: composition.cancel,
      capture: (target: HTMLTextAreaElement) => {
        if (target !== input || !this.current()) {
          this.unbind();
          return false;
        }
        flush();
        this.direct = { initial, value: input.value, caret: selection(input) };
        displayed = this.direct;
        composition.commit();
        return true;
      },
    };
    composer.sidebarInput = binding;
    const stopFocus = listen(input, "focus", takeOver);
    this.stop = () => {
      stopFocus();
      if (composer.sidebarInput === binding) {
        composer.sidebarInput = undefined;
        if (displayed && input.value === displayed.value) {
          // A later temporary replacement owns its caret even if the text
          // is identical. Otherwise keep selection moves made after typing.
          if (displayed === this.direct) {
            displayed.caret = selection(input);
          }
          input.value = committed?.() ?? initial;
          syncComposerInput(input);
        }
      }
    };
    if (composerInputHasFocus(input)) {
      takeOver();
    }
  }

  unbind(): void {
    this.composition?.cancel();
    this.composition = undefined;
    this.stop?.();
    this.stop = undefined;
  }

  apply(insert: SidebarInsertion): Selection | undefined {
    // An identical replacement still collapses the selection. Let the pane
    // validate the caret against the recovered text without saving an edit.
    const edit =
      this.direct &&
      (this.direct.initial !== this.direct.value || (!this.prefix && this.direct.initial))
        ? { original: this.direct.initial, value: this.direct.value }
        : undefined;
    const caret = edit ? this.direct?.caret : this.caret;
    if (!this.current() || this.composing) {
      return undefined;
    }
    if (!caret || (!this.prefix && !edit)) {
      this.direct = undefined;
      return undefined;
    }
    // Only the owner knows whether the original tab text is still present.
    // A common UTF-16 prefix can end halfway through a surrogate pair.
    const offset = insert(this.prefix, edit);
    if (offset === undefined) {
      if (edit && edit.original === edit.value) {
        this.direct = undefined;
      }
      return undefined;
    }
    const base = offset + (edit ? this.prefix.length : 0);
    this.prefix = "";
    this.direct = undefined;
    this.caret = undefined;
    return {
      selectionStart: base + caret.selectionStart,
      selectionEnd: base + caret.selectionEnd,
      selectionDirection: caret.selectionDirection,
    };
  }
}
