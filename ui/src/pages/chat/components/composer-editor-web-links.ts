import { invertedEffects } from "@codemirror/commands";
import { EditorState, MapMode, StateEffect, StateField, type Transaction } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { findMarkdownCodeSpans } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import { createIconElement } from "../../../components/markdown-icon.ts";
import { matchMarkdownWebLinks } from "../../../components/markdown-web-links.ts";
import { listen } from "../../../lib/reactive/listener.ts";

const webScheme = /https?:\/\//iu;
const schemeOverlap = "https://".length - 1;
const restoreEditing = StateEffect.define<number | null>({
  map: (from, changes) => (from === null ? null : changes.mapPos(from, 1, MapMode.TrackAfter)),
});

class WebLinkChip extends WidgetType {
  constructor(
    readonly raw: string,
    readonly label: string,
  ) {
    super();
  }

  override eq(other: WebLinkChip) {
    return this.raw === other.raw;
  }

  toDOM(view: EditorView) {
    const chip = view.dom.ownerDocument.createElement("button");
    chip.type = "button";
    chip.className = "chat-composer-link chat-composer-web-link";
    chip.title = this.raw;
    chip.setAttribute("aria-label", this.raw);
    chip.append(createIconElement("globe", chip.ownerDocument), this.label);
    listen(chip, "click", () => {
      const anchor = view.posAtDOM(chip) + this.raw.length;
      view.dispatch({ selection: { anchor }, userEvent: "select.webLink", scrollIntoView: true });
      view.focus();
    });
    return chip;
  }
}

function spanCursor(spans: readonly [number, number][]) {
  let next = 0;
  return (from: number, to: number) => {
    while (next < spans.length && spans[next]![1] <= from) {
      next++;
    }
    return next < spans.length && spans[next]![0] < to;
  };
}

function proseEdges(text: string) {
  const first = text.search(/[^a-zA-Z0-9 ]/u);
  let last = text.length;
  while (last && /[a-zA-Z0-9 ]/u.test(text[last - 1]!)) {
    last--;
  }
  const space = text.indexOf(" ", last);
  return {
    prefixEnd: /^[a-zA-Z]/u.test(text) ? text.lastIndexOf(" ", first) : -1,
    suffixStart: space < 0 || text.includes("]:") ? text.length + 1 : space + 1,
  };
}

export function webLinkDecorations(
  text: string,
  editingAt?: number,
  revealEndFrom: "any" | number | null | { pasteFrom: number } = "any",
) {
  if (!webScheme.test(text)) {
    return null;
  }
  const { matches, spans } = matchMarkdownWebLinks(text);
  const inCode = spanCursor(findMarkdownCodeSpans(text));
  const inLink = spanCursor(spans);
  let editing: { from: number; to: number } | undefined;
  const ranges = Decoration.set(
    matches.flatMap(({ raw, index: from, lastIndex: to }) => {
      if (inCode(from, to) || inLink(from, to) || text[from - 1] === "\\") {
        return [];
      }
      if (
        editingAt !== undefined &&
        editingAt > from &&
        (editingAt < to ||
          (editingAt === to && revealEndFrom === from) ||
          (editingAt === to &&
            revealEndFrom &&
            typeof revealEndFrom === "object" &&
            from < revealEndFrom.pasteFrom) ||
          (revealEndFrom === "any" && !/\s/u.test(text.slice(to, editingAt))))
      ) {
        editing = { from, to: Math.max(to, editingAt) };
        return [];
      }
      const url = URL.parse(raw);
      if (
        !url ||
        url.username ||
        url.password ||
        text[to] === "@" ||
        (text[to] === ":" && /\S/u.test(text[to + 1] ?? ""))
      ) {
        return [];
      }
      const label = url.host + (url.pathname === "/" ? "" : url.pathname);
      return [Decoration.replace({ widget: new WebLinkChip(raw, label) }).range(from, to)];
    }),
  );
  return { ranges, editing, matches, ...proseEdges(text) };
}

function mapProseEdit(
  previous: NonNullable<ReturnType<typeof webLinkDecorations>>,
  tr: Transaction,
) {
  if (previous.editing || !tr.isUserEvent("input.type")) {
    return undefined;
  }
  const { from, to } = tr.startState.selection.main;
  if (from !== to || (from > previous.prefixEnd && from < previous.suffixStart)) {
    return undefined;
  }
  const added = tr.newDoc.length - tr.startState.doc.length;
  if (added <= 0 || tr.newSelection.main.head !== from + added) {
    return undefined;
  }
  let insertion = true;
  tr.changes.iterChanges((start, end, _a, _b, text) => {
    insertion &&= start === from && end === from && /^[a-zA-Z0-9 ]+$/u.test(text.toString());
  });
  if (
    !insertion ||
    (from <= previous.prefixEnd && !/^[a-zA-Z]/u.test(tr.newDoc.sliceString(0, 1)))
  ) {
    return undefined;
  }
  const suffixStart = previous.suffixStart;
  if (from >= suffixStart) {
    return previous;
  }
  return {
    ...previous,
    ranges: previous.ranges.map(tr.changes),
    prefixEnd: previous.prefixEnd + added,
    suffixStart: suffixStart + added,
    matches: previous.matches.map((match) => ({
      ...match,
      index: match.index + added,
      lastIndex: match.lastIndex + added,
      sourceEnd: match.sourceEnd + added,
    })),
  };
}

export function orderedWebLinkFilter(links: ReturnType<typeof webLinkDecorations>) {
  const matches = links?.matches ?? [];
  let next = 0;
  return (from: number, to: number) => {
    while (next < matches.length && matches[next]!.sourceEnd <= from) {
      next++;
    }
    return next === matches.length || matches[next]!.index >= to;
  };
}

export const composerWebLinkExtension = StateField.define<ReturnType<typeof webLinkDecorations>>({
  create: (state) => webLinkDecorations(state.doc.toString()),
  update(previous, tr) {
    if (previous && tr.docChanged) {
      const mapped = mapProseEdit(previous, tr);
      if (mapped) {
        return mapped;
      }
    }
    if (!previous && tr.docChanged) {
      let found = false;
      tr.changes.iterChangedRanges((_from, _to, start, end) => {
        found ||= webScheme.test(
          tr.newDoc.sliceString(Math.max(0, start - schemeOverlap), end + schemeOverlap),
        );
      });
      if (!found) {
        return null;
      }
    }
    const { head } = tr.newSelection.main;
    const reveal = tr.isUserEvent("select.webLink");
    if (!tr.docChanged && !reveal) {
      if (!tr.selection || !previous) {
        return previous;
      }
      const { editing, ranges } = previous;
      if (editing && editing.from < head && head <= editing.to) {
        return previous;
      }
      const chip = ranges.iter(head);
      if (!editing && !(chip.value && chip.from < head && head < chip.to)) {
        return previous;
      }
    }
    const paste = tr.isUserEvent("input.paste");
    const active = previous?.editing;
    const selection = tr.startState.selection.main;
    const editing =
      reveal ||
      tr.isUserEvent("input.type") ||
      tr.isUserEvent("delete") ||
      !tr.docChanged ||
      (paste && active && selection.from > active.from && selection.to <= active.to);
    if (tr.isUserEvent("undo") || tr.isUserEvent("redo")) {
      const restored = tr.effects.findLast((effect) => effect.is(restoreEditing));
      return webLinkDecorations(tr.newDoc.toString(), head, restored?.value ?? null);
    }
    return webLinkDecorations(
      tr.newDoc.toString(),
      editing || paste ? head : undefined,
      editing ? "any" : paste ? { pasteFrom: selection.from } : null,
    );
  },
  provide: (field) => [
    invertedEffects.of((tr) => {
      const links = tr.startState.field(field);
      return tr.docChanged && links ? [restoreEditing.of(links.editing?.from ?? null)] : [];
    }),
    EditorView.decorations.compute([field, EditorState.readOnly], (state) =>
      state.readOnly ? Decoration.none : (state.field(field)?.ranges ?? Decoration.none),
    ),
  ],
});
