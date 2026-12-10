import { Facet, StateEffect, StateField, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import { render } from "@solidjs/web";
import type { ApplicationContext } from "../../../app/context-types.ts";
import { AgentReferenceLabel } from "../../../components/solid/agent-reference.tsx";
import {
  readAgentReferences,
  type AgentMentionRosterEntry,
  type AgentReference,
} from "../../../lib/chat/agent-references.ts";
import { ApplicationProvider } from "../../../lib/reactive/context.ts";
import { composerAtomicEditing } from "./composer-editor-atomic.ts";
import { mentionDecorations } from "./composer-editor-mentions.tsx";

/** Everything the chip layer needs from its host; roster and session agent stay live reads. */
export type ComposerAgentSource = {
  application?: ApplicationContext;
  roster: () => readonly AgentMentionRosterEntry[] | undefined;
  selfAgentId: () => string | undefined;
  pluginIds?: () => ReadonlySet<string> | undefined;
  /** Roster publications re-derive the chips without a document edit. */
  subscribe?: (listener: () => void) => () => void;
};

const agentSource = Facet.define<ComposerAgentSource, ComposerAgentSource | undefined>({
  combine: (values) => values[0],
});
const rosterChanged = StateEffect.define<null>();
const chipDisposers = new WeakMap<HTMLElement, () => void>();

/** The same chip a sent message shows. The raw `@agentId` text stays in the document. */
class AgentChip extends WidgetType {
  constructor(
    readonly agentId: string,
    readonly application: ApplicationContext | undefined,
  ) {
    super();
  }
  override eq(other: AgentChip) {
    return this.agentId === other.agentId;
  }
  toDOM() {
    const node = document.createElement("span");
    node.className = "markdown-agent-reference chat-composer-agent";
    node.dataset.agentId = this.agentId;
    const label = () => <AgentReferenceLabel agentId={this.agentId} />;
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

type AgentReferenceState = {
  references: readonly AgentReference[];
  /** The token the caret is still typing: it becomes a chip once the caret leaves it. */
  editing: AgentReference | undefined;
};

function derive(state: EditorState, editingAt?: number): AgentReferenceState {
  const source = state.facet(agentSource);
  const text = state.doc.toString();
  if (!source || !text.includes("@")) {
    return { references: [], editing: undefined };
  }
  const references = readAgentReferences(text, source.roster(), {
    selfAgentId: source.selfAgentId(),
    pluginIds: source.pluginIds?.(),
  });
  const editing =
    editingAt === undefined
      ? undefined
      : references.find(({ start, end }) => start < editingAt && editingAt <= end);
  return { references: references.filter((reference) => reference !== editing), editing };
}

const agentReferences = StateField.define<AgentReferenceState>({
  // A caret resting inside a token (a restored draft) keeps it plain until the caret leaves.
  create: (state) => derive(state, state.selection.main.head),
  update(value, transaction) {
    const refreshed = transaction.effects.some((effect) => effect.is(rosterChanged));
    if (transaction.docChanged || refreshed) {
      return derive(
        transaction.state,
        transaction.isUserEvent("input.type")
          ? transaction.state.selection.main.head
          : refreshed
            ? value.editing?.end
            : undefined,
      );
    }
    const editing = value.editing;
    if (editing && transaction.selection) {
      const head = transaction.newSelection.main.head;
      if (head <= editing.start || head > editing.end) {
        return derive(transaction.state);
      }
    }
    return value;
  },
});

const decorationCache = new WeakMap<EditorState, DecorationSet>();
/** Person chips own their text: an agent token inside a selected name never doubles up. */
function chipDecorations(state: EditorState): DecorationSet {
  const cached = decorationCache.get(state);
  if (cached) {
    return cached;
  }
  const application = state.facet(agentSource)?.application;
  const people: Array<[number, number]> = [];
  state.field(mentionDecorations, false)?.between(0, state.doc.length, (from, to) => {
    people.push([from, to]);
  });
  const decorations = Decoration.set(
    state
      .field(agentReferences)
      .references.filter(
        ({ start, end }) => !people.some(([from, to]) => start < to && end > from),
      )
      .map(({ agentId, start, end }) =>
        Decoration.replace({ widget: new AgentChip(agentId, application) }).range(start, end),
      ),
  );
  decorationCache.set(state, decorations);
  return decorations;
}

export function composerAgentExtension(input: HTMLTextAreaElement, source: ComposerAgentSource) {
  return [
    agentSource.of(source),
    agentReferences,
    EditorView.decorations.compute([agentReferences, mentionDecorations], chipDecorations),
    EditorView.atomicRanges.of((view) => chipDecorations(view.state)),
    ViewPlugin.define((view) => ({
      destroy: source.subscribe?.(() => view.dispatch({ effects: rosterChanged.of(null) })),
    })),
    composerAtomicEditing(
      chipDecorations,
      // Text may precede an agent only when it keeps the leading boundary intact.
      undefined,
      /^[a-z0-9_-]/u,
      () => !input.disabled && !input.readOnly,
    ),
  ];
}

/** Whether a draft would mount an agent chip, for the lazy editor's activation gate. */
export function hasAgentReferences(
  text: string,
  roster: readonly AgentMentionRosterEntry[] | undefined,
  selfAgentId?: string,
  pluginIds?: ReadonlySet<string>,
  editingAt?: number,
) {
  return readAgentReferences(text, roster, { selfAgentId, pluginIds }).some(
    ({ start, end }) => editingAt === undefined || !(start < editingAt && editingAt <= end),
  );
}
