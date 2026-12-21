import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, EditorState, MapMode, Prec, Transaction } from "@codemirror/state";
import { EditorView, type DecorationSet } from "@codemirror/view";

export function composerAtomicEditing(
  readRanges: (state: EditorState) => DecorationSet,
  before: RegExp | undefined,
  after: RegExp | ((state: EditorState, from: number) => RegExp) | undefined,
  canEdit: () => boolean,
) {
  const boundaryAfter = (state: EditorState, from: number) =>
    typeof after === "function" ? after(state, from) : after;
  const separateTypedText = EditorState.transactionFilter.of((transaction) => {
    if (
      !transaction.docChanged ||
      (!transaction.isUserEvent("input") && !transaction.isUserEvent("delete")) ||
      transaction.isUserEvent("input.type.compose") ||
      transaction.isUserEvent("input.complete")
    ) {
      return transaction;
    }
    const chips = readRanges(transaction.startState);
    if (!chips || chips.size === 0) {
      return transaction;
    }
    const typed = transaction.startState.selection.main;
    let insertedText: string | undefined = "";
    transaction.changes.iterChanges((_fromA, _toA, _fromB, _toB, text) => {
      insertedText =
        insertedText !== undefined && insertedText.length + text.length <= 1
          ? insertedText + text.toString()
          : undefined;
    });
    if (
      transaction.isUserEvent("input.type") &&
      typed.empty &&
      typed.head > 0 &&
      (insertedText === "'" || insertedText === "’") &&
      transaction.startState.sliceDoc(typed.head - 1, typed.head) === " "
    ) {
      const quote = insertedText;
      let chipPrecedes = false;
      chips.between(typed.head - 1, typed.head - 1, (from, to) => {
        chipPrecedes ||=
          to === typed.head - 1 && !boundaryAfter(transaction.startState, from)?.test(quote);
      });
      if (chipPrecedes) {
        return [
          transaction,
          {
            changes: { from: typed.head - 1, to: typed.head },
            sequential: true,
            selection: EditorSelection.cursor(typed.head),
          },
        ];
      }
    }
    if (
      insertedText === " " &&
      typed.empty &&
      transaction.startState.sliceDoc(typed.head, typed.head + 1) === " "
    ) {
      let chipFollows = false;
      chips.between(typed.head + 1, typed.head + 1, (chipFrom) => {
        chipFollows ||= chipFrom === typed.head + 1;
      });
      if (chipFollows) {
        return { selection: EditorSelection.cursor(typed.head + 1), scrollIntoView: true };
      }
    }
    const separators: { from: number; caret?: number }[] = [];
    let visitedFrom = -1;
    transaction.changes.iterChangedRanges((changedFrom, changedTo) => {
      chips.between(
        Math.max(0, changedFrom - 2),
        Math.min(transaction.startState.doc.length, changedTo + 2),
        (chipFrom, chipTo) => {
          if (chipFrom <= visitedFrom) {
            return;
          }
          visitedFrom = chipFrom;
          const from = transaction.changes.mapPos(chipFrom, 1, MapMode.TrackAfter);
          const to = transaction.changes.mapPos(chipTo, -1, MapMode.TrackBefore);
          if (from === null || to === null || to - from !== chipTo - chipFrom) {
            return;
          }
          if (before?.test(transaction.newDoc.sliceString(Math.max(0, from - 2), from))) {
            separators.push({
              from,
              ...(transaction.isUserEvent("input") && transaction.state.selection.main.head === from
                ? { caret: from }
                : {}),
            });
          }
          if (
            boundaryAfter(transaction.startState, chipFrom)?.test(
              transaction.newDoc.sliceString(to, Math.min(transaction.newDoc.length, to + 2)),
            )
          ) {
            separators.push({ from: to });
          }
        },
      );
    });
    if (!separators.length) {
      return transaction;
    }
    const changes = separators.map(({ from }) => ({ from, insert: " " }));
    const caret = separators.find((separator) => separator.caret !== undefined)?.caret;
    const mapped = transaction.state.changes(changes);
    const side = transaction.isUserEvent("delete.backward") ? -1 : 1;
    return [
      transaction,
      {
        changes,
        sequential: true,
        selection: EditorSelection.cursor(
          caret ?? mapped.mapPos(transaction.state.selection.main.head, side),
        ),
      },
    ];
  });

  const keepSelectionOutsideAtoms = EditorState.transactionFilter.of((transaction) => {
    if (!transaction.selection) {
      return transaction;
    }
    const chips = readRanges(transaction.state);
    if (!chips || chips.size === 0) {
      return transaction;
    }
    let changed = false;
    const ranges = transaction.selection.ranges.map((range) => {
      let { anchor, head } = range;
      const outside = (position: number, towardEnd: boolean) => {
        let next = position;
        chips.between(position, position, (from, to) => {
          if (from < position && position < to) {
            next = towardEnd ? to : from;
          }
        });
        return next;
      };
      if (range.empty) {
        chips.between(head, head, (from, to) => {
          if (from < head && head < to) {
            head = anchor = head - from < to - head ? from : to;
          }
        });
      } else {
        const forward = head >= anchor;
        anchor = outside(anchor, !forward);
        head = outside(head, forward);
      }
      changed ||= anchor !== range.anchor || head !== range.head;
      return EditorSelection.range(anchor, head);
    });
    return changed
      ? [
          transaction,
          {
            selection: EditorSelection.create(ranges, transaction.selection.mainIndex),
            sequential: true,
          },
        ]
      : transaction;
  });
  let compositionPadding: { value: string; removals: { from: number; to: number }[] } | undefined;
  function prepareComposition(view: EditorView) {
    compositionPadding = undefined;
    const selection = view.state.selection.main;
    let padLeft = false;
    let padRight = false;
    readRanges(view.state).between(selection.from, selection.to, (from, to) => {
      padLeft ||= to === selection.from;
      padRight ||= from === selection.to;
    });
    if (!padLeft && !padRight) {
      return;
    }
    const changes = [
      ...(padLeft ? [{ from: selection.from, insert: " " }] : []),
      ...(padRight ? [{ from: selection.to, insert: " " }] : []),
    ];
    const start = selection.from + Number(padLeft);
    const end = selection.to + Number(padLeft);
    view.dispatch({
      changes,
      selection:
        selection.anchor <= selection.head
          ? EditorSelection.range(start, end)
          : EditorSelection.range(end, start),
      userEvent: "input.type.compose.start",
      annotations: isolateHistory.of("before"),
    });
    compositionPadding = {
      value: view.state.doc.toString(),
      removals: changes.map((change, index) => ({
        from: change.from + index,
        to: change.from + index + 1,
      })),
    };
  }
  function finishComposition(event: CompositionEvent, view: EditorView) {
    const padding = compositionPadding;
    compositionPadding = undefined;
    if (padding && !event.data && view.state.doc.toString() === padding.value) {
      view.dispatch({
        changes: padding.removals,
        userEvent: "delete.compose",
        annotations: Transaction.addToHistory.of(false),
      });
    }
  }

  return [
    separateTypedText,
    keepSelectionOutsideAtoms,
    EditorView.domEventHandlers({
      beforeinput(event, view) {
        const { state } = view;
        const caret = state.selection.main;
        const boundary = caret.head - 1;
        if (
          event.inputType !== "insertText" ||
          !event.data ||
          !event.cancelable ||
          event.isComposing ||
          view.composing ||
          !canEdit() ||
          !caret.empty ||
          boundary < 0 ||
          state.sliceDoc(boundary, caret.head) !== " "
        ) {
          return false;
        }
        const chip = readRanges(state).iter(boundary);
        if (!chip.value || chip.to !== boundary) {
          return false;
        }
        const target = event.getTargetRanges?.()[0];
        if (
          !target?.collapsed ||
          view.posAtDOM(target.startContainer, target.startOffset) !== boundary
        ) {
          return false;
        }
        const selection = view.contentDOM.ownerDocument.getSelection();
        if (
          !selection?.isCollapsed ||
          !selection.focusNode ||
          !view.contentDOM.contains(selection.focusNode) ||
          view.posAtDOM(selection.focusNode, selection.focusOffset) !== caret.head
        ) {
          return false;
        }
        view.dispatch(state.replaceSelection(event.data), {
          userEvent: "input.type",
          scrollIntoView: true,
        });
        return true;
      },
    }),
    Prec.highest(
      EditorView.domEventHandlers({
        compositionstart(_event, view) {
          if (!canEdit()) {
            return true;
          }
          prepareComposition(view);
          return false;
        },
        compositionend(event, view) {
          finishComposition(event, view);
          return false;
        },
      }),
    ),
  ];
}
