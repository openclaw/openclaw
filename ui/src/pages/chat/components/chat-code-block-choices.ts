import { fnv1aUtf16 } from "../../../../../src/shared/fnv1a.js";
import {
  restoreMarkdownCodeChoice,
  type MarkdownCodeChoice,
} from "../../../components/markdown-code-blocks.ts";

type SavedChoice = MarkdownCodeChoice & { revision: string };

function revisionOf(wrapper: HTMLElement) {
  const code = wrapper.querySelector(".code-block-viewport code");
  const text = code?.textContent ?? "";
  const language = Array.from(code?.classList ?? []).find((name) => name.startsWith("language-"));
  return `${language}:${text.length}:${fnv1aUtf16(text)}`;
}

function retain<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    map.delete(map.keys().next().value!);
  }
}

export class ChatCodeBlockChoices {
  readonly #messages = new Map<string, Map<number, SavedChoice>>();
  readonly #applied = new WeakSet<HTMLElement>();

  readonly remember = (wrapper: HTMLElement, choice: MarkdownCodeChoice) => {
    const text = wrapper.closest(".chat-text");
    const key = text?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
    if (!text || !key) {
      return;
    }
    const index = Array.from(text.querySelectorAll(".code-block-wrapper")).indexOf(wrapper);
    const blocks = this.#messages.get(key) ?? new Map<number, SavedChoice>();
    const revision = revisionOf(wrapper);
    const previous = blocks.get(index);
    retain(
      blocks,
      index,
      { ...(previous?.revision === revision && previous), ...choice, revision },
      16,
    );
    retain(this.#messages, key, blocks, 64);
    this.#applied.add(wrapper);
  };

  restore(key: string, text: HTMLElement) {
    const blocks = this.#messages.get(key);
    if (!blocks) {
      return;
    }
    const wrappers = text.querySelectorAll<HTMLElement>(".code-block-wrapper");
    for (const [index, choice] of blocks) {
      const wrapper = wrappers[index];
      if (wrapper && !this.#applied.has(wrapper) && revisionOf(wrapper) === choice.revision) {
        restoreMarkdownCodeChoice(wrapper, choice);
        this.#applied.add(wrapper);
      }
    }
  }

  clear() {
    this.#messages.clear();
  }
}
