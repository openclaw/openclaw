import { StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { findMarkdownCodeRegions } from "../../../../../packages/markdown-core/src/markdown-code-regions.js";
import { pathForRoute } from "../../../app-route-paths.ts";
import { stampSessionTitleLabel } from "../../../components/markdown-link-display.ts";
import { composerAtomicEditing } from "./composer-editor-atomic.ts";

// Only named links to this installation's chat route become draft chips.
// Escaped punctuation in a sidebar title is literal, never a second link.
const namedLink = /\[((?:\\[^\r\n]|[^[\]\\\r\n])+)\]\((\/[^()<\s?]*\?session=[^()<>\s&#]+)\)/gu;

class SessionChip extends WidgetType {
  constructor(readonly title: string) {
    super();
  }
  override eq(other: SessionChip) {
    return this.title === other.title;
  }
  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const chip = doc.createElement("span");
    stampSessionTitleLabel(chip, doc.createElement("span"), this.title);
    chip.classList.add("markdown-session-link");
    chip.title = this.title;
    return chip;
  }
  override ignoreEvent() {
    return false;
  }
}

export function sessionLinkDecorations(text: string, basePath: string) {
  if (!text.includes("/chat?session=")) {
    return Decoration.none;
  }
  const prefix = pathForRoute("chat", basePath) + "?session=";
  const code = findMarkdownCodeRegions(text);
  return Decoration.set(
    Array.from(text.matchAll(namedLink)).flatMap((match) => {
      const [token, label, href] = match;
      if (
        !href?.startsWith(prefix) ||
        !label ||
        text[match.index - 1] === "!" ||
        text[match.index - 1] === "\\" ||
        code.some((r) => r.start <= match.index && match.index < r.end)
      ) {
        return [];
      }
      return [
        Decoration.replace({
          widget: new SessionChip(label.replace(/\\([!-/:-@[-`{-~])/gu, "$1")),
        }).range(match.index, match.index + token.length),
      ];
    }),
  );
}

export function composerSessionExtension(input: HTMLTextAreaElement, basePath: string) {
  const ranges = StateField.define({
    create: (state) => sessionLinkDecorations(state.doc.toString(), basePath),
    update(previous, tr) {
      if (!tr.docChanged) {
        return previous;
      }
      if (!previous.size) {
        let candidate = false;
        tr.changes.iterChanges((_a, _b, start, _end, inserted) => {
          candidate ||=
            inserted.toString().includes("/chat?session=") ||
            tr.newDoc.lineAt(start).text.includes("/chat?session=");
        });
        if (!candidate) {
          return previous;
        }
      }
      return sessionLinkDecorations(tr.newDoc.toString(), basePath);
    },
    provide: (field) => [
      EditorView.decorations.from(field),
      EditorView.atomicRanges.of((view) => view.state.field(field)),
    ],
  });
  return [
    ranges,
    composerAtomicEditing(
      (state) => state.field(ranges),
      undefined,
      undefined,
      () => !input.disabled && !input.readOnly,
    ),
  ];
}
