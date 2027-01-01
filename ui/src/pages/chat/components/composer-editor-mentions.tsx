import "../../../styles/chat/person-reference.css";
import { invertedEffects } from "@codemirror/commands";
import {
  EditorSelection,
  EditorState,
  Facet,
  MapMode,
  Prec,
  StateEffect,
  StateField,
  type Transaction,
  type ChangeDesc,
  type Extension,
} from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { render, spread } from "@solidjs/web";
import type { ApplicationContext } from "../../../app/context-types.ts";
import { PersonReferenceLabel } from "../../../components/solid/person-reference-label.tsx";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import type { HumanMention } from "../../../lib/chat/chat-types.ts";
import {
  MENTION_AFTER,
  MENTION_BEFORE,
  parseHumanMentionTransfer,
  prepareHumanMentionPaste,
  readHumanMentionClipboard,
  type HumanMentionTransfer,
} from "../../../lib/chat/human-mention-clipboard.ts";
import {
  HUMAN_MENTION_CLIPBOARD_TYPE,
  MAX_HUMAN_MENTIONS,
  readHumanMentions,
  withHumanMentionEdit,
} from "../../../lib/chat/human-mentions.ts";
import { ApplicationProvider } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { composerAtomicEditing } from "./composer-editor-atomic.ts";
import {
  mountComposerEditor,
  type ComposerEditorHistory,
  type ComposerEditorOptions,
  type ComposerEditorSnapshot,
} from "./composer-editor-view.tsx";

registerEnglishCatalog(registerChatComposerEnglish);

const mentionTheme = EditorView.theme({
  ".chat-composer-mention": {
    display: "inline-block",
    boxSizing: "border-box",
    maxWidth: "100%",
    lineHeight: "normal",
  },
  ".chat-composer-mention .markdown-person-reference__avatar": {
    userSelect: "text",
    WebkitUserSelect: "text",
  },
});

const chipDisposers = new WeakMap<HTMLElement, () => void>();
class MentionChip extends WidgetType {
  constructor(
    readonly profileId: string,
    readonly label: string,
    readonly application: ApplicationContext | undefined,
    readonly avatarUrl?: string,
  ) {
    super();
  }
  override eq(other: MentionChip) {
    return (
      other.profileId === this.profileId &&
      other.label === this.label &&
      other.avatarUrl === this.avatarUrl
    );
  }
  toDOM() {
    const node = document.createElement("span");
    node.className = "markdown-person-reference chat-composer-mention";
    node.dataset.profileId = this.profileId;
    const label = () => {
      spread(node, () => ({ title: t("chat.mentions.invite") }), true);
      return (
        <PersonReferenceLabel
          profileId={this.profileId}
          label={this.label}
          avatarUrl={this.avatarUrl}
        />
      );
    };
    chipDisposers.set(
      node,
      render(
        () =>
          this.application ? (
            <ApplicationProvider value={this.application}>{label()}</ApplicationProvider>
          ) : (
            label()
          ),
        node,
      ),
    );
    return node;
  }
  override destroy(node: HTMLElement) {
    chipDisposers.get(node)?.();
    chipDisposers.delete(node);
  }
  override ignoreEvent() {
    return false;
  }
}

const mentionWidgetContext = Facet.define<{
  application?: ApplicationContext;
  avatarUrls?: ReadonlyMap<string, string>;
}>();

function createMentionDecorations(
  state: EditorState,
  mentions: readonly HumanMention[],
  value = state.doc.toString(),
): DecorationSet {
  const context = state.facet(mentionWidgetContext)[0];
  return Decoration.set(
    mentions.flatMap((mention) => {
      const label = value.slice(mention.start, mention.end);
      return label.startsWith("@") && mention.start + 1 < mention.end
        ? [
            Decoration.replace({
              widget: new MentionChip(
                mention.profileId,
                label,
                context?.application,
                context?.avatarUrls?.get(mention.profileId),
              ),
            }).range(mention.start, mention.end),
          ]
        : [];
    }),
    true,
  );
}

const setMentionDecorations = StateEffect.define<DecorationSet>();
const restoreMentions = StateEffect.define<readonly HumanMention[]>({
  map: (mentions, mapping) =>
    mentions.flatMap((mention) => {
      const start = mapping.mapPos(mention.start, 1);
      const end = mapping.mapPos(mention.end, -1);
      return end > start ? [{ ...mention, start, end }] : [];
    }),
});
function readEditorMentions(state: EditorState, changes?: ChangeDesc) {
  const mentions: HumanMention[] = [];
  const chips = state.field(mentionDecorations);
  const mapped = changes ? chips.map(changes) : chips;
  mapped.between(0, changes?.newLength ?? state.doc.length, (start, end, value) => {
    const widget = value.spec.widget;
    if (widget instanceof MentionChip) {
      mentions.push({ profileId: widget.profileId, start, end });
    }
  });
  return mentions;
}

function withCurrentAccess(
  restored: readonly HumanMention[],
  current: readonly HumanMention[],
): HumanMention[] {
  const mentions: HumanMention[] = [];
  for (const mention of restored) {
    const access = (
      current.find((entry) => entry.profileId === mention.profileId && entry.access) ??
      restored.find((entry) => entry.profileId === mention.profileId && entry.access)
    )?.access;
    mentions.push(access ? { ...mention, access } : mention);
  }
  return mentions;
}

function rememberMentionHistory(
  draft: HTMLTextAreaElement,
  selected: () => readonly HumanMention[],
) {
  return invertedEffects.of((transaction) => {
    const chips = transaction.startState.field(mentionDecorations, false);
    if (
      !chips ||
      (!transaction.docChanged && !transaction.effects.some((effect) => effect.is(restoreMentions)))
    ) {
      return [];
    }
    const { changes, startState } = transaction;
    const previous = readEditorMentions(startState);
    const removed = previous.some(
      ({ start, end }) =>
        changes.mapPos(start, 1, MapMode.TrackAfter) === null ||
        changes.mapPos(end, -1, MapMode.TrackBefore) === null,
    );
    if (!removed && !transaction.effects.some((effect) => effect.is(restoreMentions))) {
      return [];
    }
    const current = draft.value === startState.doc.toString();
    const draftMentions = selected();
    for (const mention of previous) {
      const start = current ? mention.start : changes.mapPos(mention.start, 1);
      const end = current ? mention.end : changes.mapPos(mention.end, -1);
      const access = draftMentions.find(
        (entry) =>
          entry.profileId === mention.profileId && entry.start === start && entry.end === end,
      )?.access;
      if (access) {
        mention.access = access;
      }
    }
    return [restoreMentions.of(previous)];
  });
}
const mentionDecorations = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    const restored = transaction.effects.findLast((effect) => effect.is(restoreMentions));
    if (restored) {
      return createMentionDecorations(
        transaction.startState,
        restored.value,
        transaction.newDoc.toString(),
      );
    }
    for (const effect of transaction.effects) {
      if (effect.is(setMentionDecorations)) {
        return effect.value;
      }
    }
    return value.map(transaction.changes);
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of((view) => view.state.field(field)),
  ],
});

export type ComposerMentionSnapshot = ComposerEditorSnapshot & {
  mentions: readonly HumanMention[];
};

function precedesSelection(
  { value: before, selection, steps }: ComposerMentionSnapshot & ComposerEditorHistory,
  current: string,
) {
  const after = steps?.[0]?.value ?? current;
  if (steps?.length && selection.start === selection.end && before.length > after.length) {
    const removed = before.length - after.length;
    for (const at of [selection.start - removed, selection.start]) {
      if (
        at >= 0 &&
        at <= after.length &&
        before.slice(0, at) + before.slice(at + removed) === after
      ) {
        return true;
      }
    }
  }
  if (
    selection.start < selection.end &&
    after.length >= before.length - (selection.end - selection.start) &&
    after.startsWith(before.slice(0, selection.start)) &&
    after.endsWith(before.slice(selection.end))
  ) {
    return true;
  }
  let start = 0;
  while (start < before.length && before[start] === after[start]) {
    start += 1;
  }
  let end = before.length;
  for (
    let other = after.length;
    end > start && other > start && before[end - 1] === after[other - 1];
    other -= 1
  ) {
    end -= 1;
  }
  const token = Math.max(before.lastIndexOf("@", start), before.lastIndexOf("$", start));
  return (
    end === start ||
    (selection.start <= start && end <= selection.end) ||
    (token >= 0 && !before.slice(token, end).includes("\n"))
  );
}

export function mountMentionComposerEditor(
  input: HTMLTextAreaElement,
  mentions: () => readonly HumanMention[],
  application?: ApplicationContext,
  nativeHistory?: ComposerMentionSnapshot & ComposerEditorHistory,
  avatarUrls?: ReadonlyMap<string, string>,
  extensions: Extension = [],
) {
  const initialHistory =
    nativeHistory && precedesSelection(nativeHistory, input.value) ? nativeHistory : undefined;
  const canEdit = () => !input.disabled && !input.readOnly;

  let pendingTransfer: HumanMentionTransfer | undefined;
  function writeSelectedMentions(data: DataTransfer, view: EditorView) {
    const { from, to, empty } = view.state.selection.main;
    if (empty) {
      return false;
    }
    const copied = readEditorMentions(view.state)
      .filter((mention) => mention.start >= from && mention.end <= to)
      .map((mention) => ({
        profileId: mention.profileId,
        start: mention.start - from,
        end: mention.end - from,
      }));
    if (!copied.length) {
      return false;
    }
    data.setData("text/plain", view.state.sliceDoc(from, to));
    data.setData(HUMAN_MENTION_CLIPBOARD_TYPE, JSON.stringify(copied));
    return true;
  }
  function copySelection(event: ClipboardEvent, cut: boolean, view: EditorView) {
    if (!event.clipboardData || !writeSelectedMentions(event.clipboardData, view)) {
      return false;
    }
    const { from, to } = view.state.selection.main;
    event.preventDefault();
    if (cut && canEdit()) {
      view.dispatch({
        changes: { from, to },
        selection: EditorSelection.cursor(from),
        userEvent: "delete.cut",
        scrollIntoView: true,
      });
    }
    return true;
  }
  function insertTransfer(view: EditorView, copied: HumanMentionTransfer, userEvent: string) {
    const { from, to } = view.state.selection.main;
    pendingTransfer = prepareHumanMentionPaste(view.state.doc.toString(), from, to, copied);
    view.dispatch({ ...view.state.replaceSelection(pendingTransfer.text), userEvent });
  }
  function transferredMentions(transaction: Transaction): HumanMention[] | undefined {
    if (
      !transaction.isUserEvent("input.paste") &&
      !transaction.isUserEvent("input.drop") &&
      !transaction.isUserEvent("move.drop")
    ) {
      return undefined;
    }
    const paste = pendingTransfer;
    pendingTransfer = undefined;
    if (!paste) {
      return undefined;
    }
    const restored: HumanMention[] = [];
    transaction.changes.iterChanges((_fromA, _toA, fromB, _toB, inserted) => {
      const text = inserted.toString();
      const offset = text.startsWith(paste.text) ? 0 : text.startsWith(" " + paste.text) ? 1 : -1;
      if (offset < 0 || !["", " "].includes(text.slice(offset + paste.text.length))) {
        return;
      }
      restored.push(
        ...paste.mentions.map((mention) => ({
          profileId: mention.profileId,
          start: mention.start + fromB + offset,
          end: mention.end + fromB + offset,
        })),
      );
    });
    return restored;
  }

  const admittedMentions = readHumanMentions(input.value, mentions()) ?? [];
  const options: ComposerEditorOptions = {
    extensions: [
      extensions,
      mentionWidgetContext.of({ application, avatarUrls }),
      mentionDecorations.init((state) =>
        createMentionDecorations(state, initialHistory?.mentions ?? admittedMentions),
      ),
      composerAtomicEditing(
        (state) => state.field(mentionDecorations, false) ?? Decoration.none,
        MENTION_BEFORE,
        MENTION_AFTER,
        canEdit,
      ),
      rememberMentionHistory(input, mentions),
      EditorState.transactionFilter.of((transaction) => {
        const copied = pendingTransfer;
        if (
          !copied ||
          (!transaction.isUserEvent("input.drop") && !transaction.isUserEvent("move.drop"))
        ) {
          return transaction;
        }
        const changes: { from: number; to: number; insert: string }[] = [];
        transaction.changes.iterChanges((_fromA, _toA, fromB, toB, inserted) => {
          if (inserted.toString() !== copied.text) {
            return;
          }
          pendingTransfer = prepareHumanMentionPaste(
            transaction.newDoc.toString(),
            fromB,
            toB,
            copied,
          );
          if (pendingTransfer.text !== copied.text) {
            changes.push({ from: fromB, to: toB, insert: pendingTransfer.text });
          }
        });
        return changes.length ? [transaction, { changes, sequential: true }] : transaction;
      }),
      EditorState.transactionExtender.of((transaction) => {
        const pasted = transferredMentions(transaction);
        if (!pasted) {
          return null;
        }
        const kept = readEditorMentions(transaction.startState, transaction.changes);
        const admitted = pasted.slice(0, Math.max(0, MAX_HUMAN_MENTIONS - kept.length));
        return {
          effects: restoreMentions.of(
            withCurrentAccess([...kept, ...admitted], mentions()).toSorted(
              (left, right) => left.start - right.start,
            ),
          ),
        };
      }),
      Prec.high(
        EditorView.domEventHandlers({
          copy(event, view) {
            return copySelection(event, false, view);
          },
          cut(event, view) {
            return copySelection(event, true, view);
          },
          dragstart(event, view) {
            if (event.dataTransfer) {
              writeSelectedMentions(event.dataTransfer, view);
            }
            return false;
          },
          drop(event) {
            pendingTransfer = readHumanMentionClipboard(event.dataTransfer);
            return false;
          },
          paste(event, view) {
            const copied = readHumanMentionClipboard(event.clipboardData);
            pendingTransfer = undefined;
            if (!copied) {
              return false;
            }
            event.preventDefault();
            insertTransfer(view, copied, "input.paste");
            return true;
          },
        }),
      ),
      mentionTheme,
    ],
    restoresAtomicRanges: (effect) => effect.is(restoreMentions) && effect.value.length > 0,
    sync(view, previous) {
      const next = input.value;
      const nextMentions = readHumanMentions(next, mentions()) ?? [];
      const chips = view.state.field(mentionDecorations);
      if (next !== previous || chips.size !== nextMentions.length) {
        return [restoreMentions.of(nextMentions)];
      }
      const cursor = chips.iter();
      let avatarsChanged = false;
      for (const mention of nextMentions) {
        const chip = cursor.value?.spec.widget;
        if (
          cursor.from !== mention.start ||
          cursor.to !== mention.end ||
          !(chip instanceof MentionChip) ||
          chip.profileId !== mention.profileId
        ) {
          return [restoreMentions.of(nextMentions)];
        }
        avatarsChanged ||= chip.avatarUrl !== avatarUrls?.get(mention.profileId);
        cursor.next();
      }
      return avatarsChanged
        ? [setMentionDecorations.of(createMentionDecorations(view.state, nextMentions, next))]
        : [];
    },
    onEdit(update, publish) {
      const historical = update.transactions
        .flatMap((transaction) => transaction.effects)
        .findLast((effect) => effect.is(restoreMentions));
      if (update.docChanged || historical) {
        const replayed = update.transactions.some(
          (transaction) => transaction.isUserEvent("undo") || transaction.isUserEvent("redo"),
        );
        const restored =
          historical && replayed
            ? withCurrentAccess(historical.value, mentions())
            : historical?.value;
        publish((edit, emit, next) => withHumanMentionEdit(next, restored, edit, emit));
      }
    },
  };
  const editor = mountComposerEditor(input, options, initialHistory);
  return {
    view: editor.view,
    sync: editor.sync,
    destroy: editor.destroy,
    transfer(text: string, raw: string, drop: boolean) {
      if (!canEdit()) {
        return;
      }
      const userEvent = drop ? "input.drop" : "input.paste";
      const copied = parseHumanMentionTransfer(text, raw);
      if (copied) {
        insertTransfer(editor.view, copied, userEvent);
      } else {
        editor.view.dispatch({ ...editor.view.state.replaceSelection(text), userEvent });
      }
    },
  };
}
