import { EditorState, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { findMarkdownLinkSourceSpans } from "../../../../../packages/markdown-core/src/link-spans.js";
import { findMarkdownCodeSpans } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import { createIconElement } from "../../../components/markdown-icon.ts";
import { matchMarkdownWebLinks } from "../../../components/markdown.ts";
import { listen } from "../../../lib/reactive/listener.ts";

const webScheme = /https?:\/\//iu;
const schemeOverlap = "https://".length - 1;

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

export function webLinkDecorations(text: string, editingAt?: number, interiorOnly = false) {
  if (!webScheme.test(text)) {
    return null;
  }
  const excluded = [...findMarkdownCodeSpans(text), ...findMarkdownLinkSourceSpans(text)];
  let editing: { from: number; to: number } | undefined;
  const ranges = Decoration.set(
    matchMarkdownWebLinks(text).flatMap(({ raw, index: from, lastIndex: to }) => {
      if (excluded.some(([start, end]) => from < end && to > start) || text[from - 1] === "\\") {
        return [];
      }
      if (
        editingAt !== undefined &&
        editingAt > from &&
        (editingAt < to || (!interiorOnly && !/\s/u.test(text.slice(to, editingAt))))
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
  return { ranges, editing };
}

export function outsideWebLinks(
  links: ReturnType<typeof webLinkDecorations>,
  from: number,
  to: number,
) {
  if (!links) {
    return true;
  }
  if (links.editing && from < links.editing.to && to > links.editing.from) {
    return false;
  }
  const link = links.ranges.iter(from);
  return !link.value || link.to <= from || link.from >= to;
}

export const composerWebLinkExtension = StateField.define<ReturnType<typeof webLinkDecorations>>({
  create: (state) => webLinkDecorations(state.doc.toString()),
  update(previous, tr) {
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
      (paste && active && selection.from >= active.from && selection.to <= active.to);
    const interiorOnly = tr.isUserEvent("undo") || tr.isUserEvent("redo") || (paste && !editing);
    return webLinkDecorations(
      tr.newDoc.toString(),
      editing || interiorOnly ? head : undefined,
      interiorOnly,
    );
  },
  provide: (field) =>
    EditorView.decorations.compute([field, EditorState.readOnly], (state) =>
      state.readOnly ? Decoration.none : (state.field(field)?.ranges ?? Decoration.none),
    ),
});
