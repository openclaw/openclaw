import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

export type TitleMessage = { role: "user" | "assistant"; text: string };

const MAX_CONTEXT = 8_000;
const MAX_MESSAGE = 2_000;
const MIN_LATER_USER_MESSAGE = 160;
const OMITTED = "[Earlier content truncated]\n\n";
const TRUNCATED = "\n[Content truncated]\n";

function limitTitleMessage(text: string, budget: number) {
  if (text.length <= budget) {
    return text;
  }
  const room = budget - TRUNCATED.length;
  if (room <= 0) {
    return "";
  }
  return (
    sliceUtf16Safe(text, 0, Math.ceil(room / 2)) +
    TRUNCATED +
    sliceUtf16Safe(text, text.length - Math.floor(room / 2))
  );
}

export function formatSessionTitleContext(messages: readonly TitleMessage[]) {
  const sections = messages.flatMap(({ role, text }, index) => {
    const content = text.trim();
    return content && (role === "user" || role === "assistant")
      ? [{ index, role, content, prefix: `${role.toUpperCase()}:\n` }]
      : [];
  });
  const selected = new Map<number, string>();
  let remaining = MAX_CONTEXT - OMITTED.length;
  const add = (section: (typeof sections)[number], budget: number) => {
    if (selected.has(section.index)) {
      return;
    }
    const limit = Math.min(budget, remaining) - section.prefix.length - 2;
    if (limit <= TRUNCATED.length) {
      return;
    }
    const contents = limitTitleMessage(section.content, limit);
    if (!contents) {
      return;
    }
    const text = section.prefix + contents;
    selected.set(section.index, text);
    remaining -= text.length + 2;
  };

  const users = sections.filter((section) => section.role === "user");
  if (!users.length) {
    return "";
  }
  const opening = users.slice(0, 2);
  for (const section of opening) {
    add(section, MAX_MESSAGE);
  }
  const laterUsers = users.slice(opening.length);
  const assistantBudget = sections.some((section) => section.role === "assistant")
    ? MAX_MESSAGE
    : 0;
  const share = Math.max(
    MIN_LATER_USER_MESSAGE,
    Math.floor((remaining - assistantBudget) / Math.max(1, laterUsers.length)),
  );
  for (const section of laterUsers.toReversed()) {
    add(section, Math.min(MAX_MESSAGE, share, remaining - assistantBudget));
  }
  for (const section of sections.toReversed()) {
    if (section.role === "assistant") {
      add(section, MAX_MESSAGE);
    }
  }
  for (const role of ["user", "assistant"] as const) {
    for (const section of sections.toReversed()) {
      const previous = selected.get(section.index);
      if (section.role !== role || previous === undefined) {
        continue;
      }
      const expanded =
        section.prefix +
        limitTitleMessage(section.content, previous.length + remaining - section.prefix.length);
      remaining -= expanded.length - previous.length;
      selected.set(section.index, expanded);
    }
  }
  const retained = sections.filter((section) => selected.has(section.index));
  const truncated = retained.some(
    (section) => selected.get(section.index) !== section.prefix + section.content,
  );
  return `${truncated || retained.length < sections.length ? OMITTED : ""}${retained.map((section) => selected.get(section.index)).join("\n\n")}`;
}
