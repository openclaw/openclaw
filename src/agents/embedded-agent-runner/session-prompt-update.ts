import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  retireRuntimeContextPromptUpdate,
  SYSTEM_PROMPT_UPDATE_HEADER,
} from "../../../packages/agent-core/src/operator-messages.js";
import {
  escapeInternalRuntimeContextDelimiters,
  getOpenClawSystemUpdateKind,
  readRuntimeContextFragments,
} from "../internal-runtime-context.js";
import type { AgentMessage } from "../runtime/index.js";
import {
  applyChangedLines,
  isPartialUpdate,
  OPENING_TEXT,
  promptDelta,
  SECTION_ORDER_CHANGED,
  splitPromptSections,
} from "./session-prompt-delta.js";

export { SYSTEM_PROMPT_UPDATE_HEADER };

export function retirePromptUpdates(messages: AgentMessage[], restart: boolean): AgentMessage[] {
  if (!restart) {
    return messages;
  }
  let changed = false;
  const retained = messages.flatMap((message) => {
    if (getOpenClawSystemUpdateKind(message) === "prompt-update") {
      changed = true;
      return [];
    }
    const kept = message.role === "custom" ? retireRuntimeContextPromptUpdate(message) : message;
    changed ||= kept !== message;
    return kept ? [kept] : [];
  });
  return changed ? retained : messages;
}

/** Prompt updates carried by messages or stored entries, as standalone rows or runtime context. */
export function sentPromptUpdates(history: readonly unknown[]): string[] {
  return history.flatMap((item) => {
    const entry = asOptionalRecord(item);
    const message = entry?.type === "custom_message" ? { ...entry, role: "custom" } : item;
    if (getOpenClawSystemUpdateKind(message) === "prompt-update") {
      const content = asOptionalRecord(message)?.content;
      return typeof content === "string" ? [content] : [];
    }
    return readRuntimeContextFragments(message)
      .filter(
        (fragment) =>
          fragment.kind === "runtime-instruction" &&
          fragment.text.startsWith(SYSTEM_PROMPT_UPDATE_HEADER),
      )
      .map((fragment) => fragment.text);
  });
}

type PromptView = Array<[heading: string, text: string]>;

const PLACEMENT = /\n\(Placed (?:first|after (.+))\.\)$/;

function promptView(text: string): PromptView {
  return splitPromptSections(text).map((section) => {
    const lineEnd = section.indexOf("\n");
    const heading = section.startsWith("## ")
      ? section.slice(0, lineEnd < 0 ? section.length : lineEnd)
      : "";
    return [heading, escapeInternalRuntimeContextDelimiters(section.trimEnd())];
  });
}

function viewText(view: PromptView): string {
  return view.map(([, text]) => text).join("\n");
}

function applyPromptUpdate(view: PromptView, update: string): PromptView {
  if (!update.startsWith(SYSTEM_PROMPT_UPDATE_HEADER)) {
    return view;
  }
  const body = update.slice(SYSTEM_PROMPT_UPDATE_HEADER.length).replace(/^\n+/, "");
  if (body.startsWith(SECTION_ORDER_CHANGED)) {
    return promptView(body.slice(SECTION_ORDER_CHANGED.length));
  }
  let next = [...view];
  const pieces = promptView(body);
  for (let start = 0; start < pieces.length;) {
    const heading = pieces[start]![0];
    let end = start + 1;
    while (end < pieces.length && pieces[end]![0] === heading) {
      end += 1;
    }
    const group = pieces.slice(start, end);
    start = end;
    if (group.length === 1 && group[0]![1] === `${heading}\n(removed)`) {
      next = next.filter(([name]) => name !== heading);
      continue;
    }
    const last = group.at(-1)!;
    const placement = PLACEMENT.exec(last[1]);
    if (placement) {
      group[group.length - 1] = [heading, last[1].slice(0, placement.index)];
    }
    if (group.length > 1 && next.filter(([name]) => name === heading).length === group.length) {
      let occurrence = 0;
      next = next.map((section) => (section[0] === heading ? group[occurrence++]! : section));
      continue;
    }
    const first = next.findIndex(([name]) => name === heading);
    if (isPartialUpdate(group[0]![1])) {
      const known = next.filter(([name]) => name === heading);
      const unknown = `${heading}\n(unknown)`;
      const patched =
        known.length === 1 &&
        known[0]![1] !== unknown &&
        applyChangedLines(known[0]![1], group[0]![1]);
      next = next.map((section) =>
        section[0] === heading ? [heading, patched || unknown] : section,
      );
      continue;
    }
    const after = placement?.[1] === OPENING_TEXT ? "" : placement?.[1];
    const at =
      first >= 0
        ? first
        : placement
          ? after === undefined
            ? 0
            : next.findLastIndex(([name]) => name === after) + 1
          : next.length;
    next = next.filter(([name]) => name !== heading);
    next.splice(Math.min(at, next.length), 0, ...group);
  }
  return next;
}

/**
 * The update a request needs so the model's effective instructions (the pinned prefix plus the
 * retained updates) match the current rendering, or undefined when they already match.
 */
export function reconcilePromptUpdate(params: {
  prefix: string;
  renderedPrefix: string;
  history: readonly unknown[];
  fresh?: string;
}): string | undefined {
  const seen = sentPromptUpdates(params.history).reduce(
    applyPromptUpdate,
    promptView(params.prefix),
  );
  const target = viewText(promptView(params.renderedPrefix));
  if (
    params.fresh &&
    !promptDelta(viewText(applyPromptUpdate(seen, params.fresh)), target).length
  ) {
    return params.fresh;
  }
  return cumulativePromptUpdate(promptDelta(viewText(seen), target)) ?? params.fresh;
}

/** Whether an update leaves the given rendering unchanged, so a checkpoint of it accounts for the update. */
export function promptUpdateKeeps(renderedPrefix: string, update: string): boolean {
  if (!update.startsWith(SYSTEM_PROMPT_UPDATE_HEADER)) {
    return false;
  }
  const view = promptView(renderedPrefix);
  return !promptDelta(viewText(applyPromptUpdate(view, update)), viewText(view)).length;
}

function cumulativePromptUpdate(sections: readonly string[]): string | undefined {
  return sections.length ? `${SYSTEM_PROMPT_UPDATE_HEADER}\n\n${sections.join("\n\n")}` : undefined;
}
