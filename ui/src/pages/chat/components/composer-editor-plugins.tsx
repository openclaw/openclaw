import { Facet, StateEffect, StateField, type EditorState } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
} from "@codemirror/view";
import { render } from "@solidjs/web";
import type { ApplicationContext } from "../../../app/context-types.ts";
import { PluginReference } from "../../../components/solid/plugin-reference.tsx";
import {
  readInstalledPlugins,
  readLeadingPluginMention,
  subscribeInstalledPlugins,
  type LeadingPluginMention,
} from "../../../lib/chat/plugin-mentions.ts";
import { ApplicationProvider } from "../../../lib/reactive/context.ts";
import { composerAtomicEditing } from "./composer-editor-atomic.ts";
import { mentionDecorations } from "./composer-editor-mentions.tsx";

/** What the plugin chip needs from its host. */
export type ComposerPluginSource = {
  application?: ApplicationContext;
  /** A leading id the agent layer chips (and sends as an agent span) stays the agent's. */
  claimedByAgent?: (id: string) => boolean;
};

const pluginSource = Facet.define<ComposerPluginSource, ComposerPluginSource | undefined>({
  combine: (values) => values[0],
});
const catalogChanged = StateEffect.define();
const chipDisposers = new WeakMap<HTMLElement, () => void>();

/** The same pill the queue and sent bubbles draw. The raw `@pluginId` stays in the document. */
class PluginChip extends WidgetType {
  constructor(
    readonly pluginId: string,
    readonly application: ApplicationContext | undefined,
  ) {
    super();
  }
  override eq(other: PluginChip) {
    return this.pluginId === other.pluginId;
  }
  toDOM() {
    const node = document.createElement("span");
    node.className = "chat-composer-plugin";
    node.dataset.pluginId = this.pluginId;
    const chip = () => <PluginReference pluginId={this.pluginId} />;
    chipDisposers.set(
      node,
      render(
        () =>
          this.application ? (
            <ApplicationProvider value={this.application}>{chip()}</ApplicationProvider>
          ) : (
            chip()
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

type PluginReferenceState = {
  reference: LeadingPluginMention | undefined;
  /** Caret still inside the token: it becomes a chip once the caret leaves. */
  editing: boolean;
};

function derive(state: EditorState, editingAt?: number): PluginReferenceState {
  const source = state.facet(pluginSource);
  const text = state.doc.sliceString(0, Math.min(state.doc.length, 256));
  const reference = source ? readLeadingPluginMention(text) : undefined;
  if (
    !reference ||
    !readInstalledPlugins(source?.application)?.has(reference.pluginId) ||
    source?.claimedByAgent?.(reference.pluginId)
  ) {
    return { reference: undefined, editing: false };
  }
  return editingAt !== undefined && reference.start < editingAt && editingAt <= reference.end
    ? { reference: undefined, editing: true }
    : { reference, editing: false };
}

const pluginReference = StateField.define<PluginReferenceState>({
  create: (state) => derive(state, state.selection.main.head),
  update(value, transaction) {
    const refreshed = transaction.effects.some((effect) => effect.is(catalogChanged));
    if (transaction.docChanged || refreshed) {
      return derive(
        transaction.state,
        transaction.isUserEvent("input.type") ? transaction.state.selection.main.head : undefined,
      );
    }
    if (value.editing && transaction.selection) {
      return derive(transaction.state, transaction.newSelection.main.head);
    }
    return value;
  },
});

const decorationCache = new WeakMap<EditorState, DecorationSet>();
function chipDecorations(state: EditorState): DecorationSet {
  const cached = decorationCache.get(state);
  if (cached) {
    return cached;
  }
  const { reference } = state.field(pluginReference);
  let person = false;
  if (reference) {
    // An explicit person selection at the start owns its text (the prompt slot yields too).
    state.field(mentionDecorations, false)?.between(0, reference.end, (from) => {
      if (from === 0) {
        person = true;
      }
    });
  }
  const decorations =
    reference && !person
      ? Decoration.set([
          Decoration.replace({
            widget: new PluginChip(reference.pluginId, state.facet(pluginSource)?.application),
          }).range(reference.start, reference.end),
        ])
      : Decoration.none;
  decorationCache.set(state, decorations);
  return decorations;
}

export function composerPluginExtension(input: HTMLTextAreaElement, source: ComposerPluginSource) {
  return [
    pluginSource.of(source),
    pluginReference,
    EditorView.decorations.compute([pluginReference, mentionDecorations], chipDecorations),
    EditorView.atomicRanges.of((view) => chipDecorations(view.state)),
    ViewPlugin.define((view) => ({
      destroy: subscribeInstalledPlugins(() => view.dispatch({ effects: catalogChanged.of(null) })),
    })),
    composerAtomicEditing(
      chipDecorations,
      undefined,
      /^[A-Za-z0-9._/-]/u,
      () => !input.disabled && !input.readOnly,
    ),
  ];
}

/** Whether a draft would mount a plugin chip, for the lazy editor's activation gate. */
export function hasPluginReference(
  text: string,
  application: ApplicationContext | undefined,
  claimedByAgent?: (id: string) => boolean,
) {
  const reference = readLeadingPluginMention(text);
  return Boolean(
    reference &&
    readInstalledPlugins(application)?.has(reference.pluginId) &&
    !claimedByAgent?.(reference.pluginId),
  );
}
