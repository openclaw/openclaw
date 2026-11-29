import { defineLanguageFacet, Language, syntaxTree } from "@codemirror/language";
import { Compartment, EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { GFM, parser } from "@lezer/markdown";

// A cheap demand probe, not syntax admission. Plain person/skill drafts never
// install the language parser; once needed CM owns it for this editor's lifetime.
const markdownCandidate =
  /[*_`]|~~|\[[^\n]*\]|(?:^|\n) {0,3}(?:#{1,6}[ \t]|>|[-+][ \t]|\d+[.)][ \t])/u;

const markdownParser = parser.configure(GFM);
const markdownLanguage = new Language(defineLanguageFacet(), markdownParser, [], "markdown");
const inlineClasses: Record<string, string> = {
  StrongEmphasis: "strong",
  Emphasis: "emphasis",
  Strikethrough: "strike",
  InlineCode: "code",
  Link: "link",
};
const blockClasses: Record<string, string> = {
  Blockquote: "quote",
  ListItem: "list-item",
  FencedCode: "code-block",
};
const inlineMarks = new Set(["EmphasisMark", "StrikethroughMark", "CodeMark", "LinkMark", "URL"]);

/** Admission validates candidates with the same parser as decorations. */
export function hasComposerMarkdown(value: string) {
  if (!markdownCandidate.test(value)) {
    return false;
  }
  let found = false;
  markdownParser.parse(value).iterate({
    enter({ name }) {
      found ||= Boolean(
        inlineClasses[name] || blockClasses[name] || /^ATXHeading[1-6]$/u.test(name),
      );
      return !found;
    },
  });
  return found;
}

class ListMarker extends WidgetType {
  constructor(readonly label: string) {
    super();
  }
  override eq(other: ListMarker) {
    return this.label === other.label;
  }
  toDOM() {
    const marker = document.createElement("span");
    marker.className = "chat-composer-rich-list-marker";
    marker.textContent = this.label;
    return marker;
  }
}

type Span = { from: number; to: number };

function buildDecorations(view: EditorView) {
  const state = view.state;
  const ranges: Range<Decoration>[] = [];
  const hidden: Range<Decoration>[] = [];
  const protectedRanges: Span[] = [];
  // Recipient/skill owners retain their atomic widgets, even inside Markdown.
  // This runs in the view after all their state fields have been initialized.
  for (const readRanges of state.facet(EditorView.atomicRanges)) {
    if (readRanges !== markdownAtomicRanges) {
      readRanges(view).between(0, state.doc.length, (from, to) => {
        protectedRanges.push({ from, to });
      });
    }
  }
  const lineClasses = new Map<number, Set<string>>();
  const touches = (from: number, to: number) =>
    state.selection.ranges.some((range) => range.from <= to && range.to >= from);
  const touchesLines = (from: number, to: number) =>
    touches(state.doc.lineAt(from).from, state.doc.lineAt(to).to);
  const hide = (from: number, to: number, decoration = Decoration.replace({})) => {
    if (from < to && !protectedRanges.some((range) => from < range.to && to > range.from)) {
      const range = decoration.range(from, to);
      ranges.push(range);
      hidden.push(range);
    }
  };
  const hideWithSpace = ({ from, to }: Span) =>
    hide(from, to + (state.sliceDoc(to, to + 1) === " " ? 1 : 0));
  const addLineClass = (from: number, to: number, name: string) => {
    for (let line = state.doc.lineAt(from); ; line = state.doc.line(line.number + 1)) {
      const names = lineClasses.get(line.from) ?? new Set<string>();
      names.add(name);
      lineClasses.set(line.from, names);
      if (line.to >= to || line.number === state.doc.lines) {
        break;
      }
    }
  };

  syntaxTree(state).iterate({
    enter({ name, from, to, node }) {
      const heading = /^ATXHeading([1-6])$/u.exec(name);
      if (heading) {
        addLineClass(from, to, `chat-composer-rich-heading-${heading[1]}`);
      }
      const block = blockClasses[name];
      if (block) {
        addLineClass(from, to, `chat-composer-rich-${block}`);
      }
      if ((name === "HeaderMark" || name === "QuoteMark") && !touchesLines(from, to)) {
        hideWithSpace(node);
      } else if (name === "ListMark" && !touchesLines(from, to)) {
        const raw = state.sliceDoc(from, to);
        hide(
          from,
          to,
          Decoration.replace({ widget: new ListMarker(/^\d/u.test(raw) ? raw : "•") }),
        );
      } else if (name === "FencedCode" && !touchesLines(from, to)) {
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.name === "CodeMark" || child.name === "CodeInfo") {
            hide(child.from, child.to);
          }
        }
      }
      const inline = inlineClasses[name];
      if (!inline) {
        return;
      }
      const marks: Span[] = [];
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (inlineMarks.has(child.name) || child.name === "LinkTitle") {
          marks.push(child);
        }
      }
      const contentFrom = marks[0]?.to ?? from;
      const contentTo = (name === "Link" ? marks[1]?.from : marks.at(-1)?.from) ?? to;
      if (contentFrom < contentTo) {
        ranges.push(
          Decoration.mark({ class: `chat-composer-rich-${inline}` }).range(contentFrom, contentTo),
        );
      }
      if (touches(from, to) || state.doc.lineAt(from).number !== state.doc.lineAt(to).number) {
        return;
      }
      if (name === "Link" && marks[1]) {
        hide(marks[0]!.from, marks[0]!.to);
        hide(marks[1].from, to);
      } else {
        marks.forEach((mark) => hide(mark.from, mark.to));
      }
    },
  });
  for (const [from, names] of lineClasses) {
    ranges.push(Decoration.line({ class: [...names].join(" ") }).range(from));
  }
  return { decorations: Decoration.set(ranges, true), hidden: Decoration.set(hidden, true) };
}

const markdownView = ViewPlugin.fromClass(
  class {
    value: ReturnType<typeof buildDecorations>;
    constructor(view: EditorView) {
      this.value = buildDecorations(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        syntaxTree(update.startState) !== syntaxTree(update.state) ||
        update.transactions.some((transaction) => transaction.effects.length > 0)
      ) {
        this.value = buildDecorations(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.value.decorations },
);

function markdownAtomicRanges(view: EditorView) {
  return view.plugin(markdownView)?.value.hidden ?? Decoration.none;
}

// No HTML, links, keymaps or document rewrites: Markdown is presentation only.
const activeMarkdown: Extension = [
  markdownLanguage,
  markdownView,
  EditorView.atomicRanges.of(markdownAtomicRanges),
];

export function composerMarkdownExtension(value: string): Extension {
  const language = new Compartment();
  const inactive: Extension = [];
  return [
    language.of(markdownCandidate.test(value) ? activeMarkdown : inactive),
    EditorState.transactionExtender.of((transaction) => {
      if (!transaction.docChanged || language.get(transaction.startState) !== inactive) {
        return null;
      }
      // Probe lines without serializing the draft or invoking the grammar.
      for (const line of transaction.newDoc.iterLines()) {
        if (markdownCandidate.test(line)) {
          return { effects: language.reconfigure(activeMarkdown) };
        }
      }
      return null;
    }),
  ];
}
