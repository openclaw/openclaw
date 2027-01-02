import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

export const SECTION_ORDER_CHANGED =
  "Section order changed. The complete current system prompt below replaces all earlier sections and their order.\n\n";

export const OPENING_TEXT = "the opening text";

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

function splitAtHeadings(text: string): string[] {
  const sections: string[] = [];
  let current = "";
  let fence: string | undefined;
  for (const line of text.split(/(?<=\n)/)) {
    const marker = FENCE.exec(line)?.[1];
    if (fence === undefined && line.startsWith("## ") && current) {
      sections.push(current);
      current = "";
    }
    if (marker && fence === undefined) {
      fence = marker;
    } else if (
      marker &&
      fence &&
      marker[0] === fence[0] &&
      marker.length >= fence.length &&
      !line.trim().slice(marker.length)
    ) {
      fence = undefined;
    }
    current += line;
  }
  return [...sections, current];
}

export function splitPromptSections(text: string): string[] {
  return splitAtHeadings(text).filter((section) => section.trim());
}

function promptSections(text: string) {
  const sections = new Map<string, string[]>();
  const order = new Set<string>();
  for (const section of splitAtHeadings(text)) {
    const lineEnd = section.indexOf("\n");
    const heading = section.startsWith("## ")
      ? section.slice(0, lineEnd < 0 ? section.length : lineEnd)
      : "";
    const group = sections.get(heading) ?? [];
    order.add(JSON.stringify([heading, group.length]));
    group.push(section);
    sections.set(heading, group);
  }
  return { sections, order };
}

const LINES_CHANGED =
  "(Partial update, not a replacement: only these lines changed. Keep the rest of this section.)";
const CHANGES_END = "(End of changes.)";
const REMOVED = "Removed: ";
const ADDED_AFTER = "Added after: ";

const lineBlocks = (text: string) => text.trimEnd().split(/\n(?=[^\n])/);

const lineReference = (block: string) => {
  const line = block.trimEnd();
  return line.length > 80 ? `${truncateUtf16Safe(line, 80)}…` : line;
};

export const isPartialUpdate = (section: string) => lineBlocks(section)[1] === LINES_CHANGED;

export function applyChangedLines(section: string, update: string): string | undefined {
  const [heading, marker, ...changes] = lineBlocks(update);
  const lines = lineBlocks(section);
  if (marker !== LINES_CHANGED || changes.pop() !== CHANGES_END || lines[0] !== heading) {
    return undefined;
  }
  while (changes.length) {
    const change = changes.shift()!;
    const removed = change.startsWith(REMOVED);
    const reference = change.slice((removed ? REMOVED : ADDED_AFTER).length);
    const matches = lines.filter((line) => lineReference(line) === reference);
    if (matches.length > 1 || (!removed && !matches.length)) {
      return undefined;
    }
    const index = lines.indexOf(matches[0]!);
    const added = removed ? [] : changes.splice(0, 1);
    if (removed ? index >= 0 : lines[index + 1] !== added[0]) {
      lines.splice(index + added.length, removed ? 1 : 0, ...added);
    }
  }
  return lines.join("\n");
}

function changedLines(previous: string, current: string): string | undefined {
  const before = new Set(lineBlocks(previous));
  const after = lineBlocks(current);
  const update = [
    after[0],
    LINES_CHANGED,
    ...[...before]
      .filter((line) => !after.includes(line))
      .map((line) => REMOVED + lineReference(line)),
    ...after.flatMap((line, index) =>
      before.has(line) ? [] : [ADDED_AFTER + lineReference(after[index - 1] ?? ""), line],
    ),
    CHANGES_END,
  ].join("\n");
  return update.length * 2 < current.length &&
    !/`{3}|~{3}/.test(`${previous}\n${current}`) &&
    [previous, current].every((text) => applyChangedLines(text, update) === current.trimEnd())
    ? update
    : undefined;
}

export function promptDelta(previous: string, current: string): string[] {
  const before = promptSections(previous);
  const after = promptSections(current);
  const beforeOrder = [...before.order].filter((heading) => after.order.has(heading));
  const afterOrder = [...after.order].filter((heading) => before.order.has(heading));
  const ambiguous = [...after.sections].some(([heading, group]) => {
    const count = before.sections.get(heading)?.length ?? 0;
    return count > 0 && count !== group.length && Math.max(count, group.length) > 1;
  });
  if (ambiguous || beforeOrder.some((heading, index) => heading !== afterOrder[index])) {
    return [SECTION_ORDER_CHANGED + current];
  }
  const sections: string[] = [];
  const headings = [...after.sections.keys()];
  const lastKept = headings.findLastIndex((heading) => before.sections.has(heading));
  for (const [index, [heading, group]] of [...after.sections].entries()) {
    const section = group.join("");
    if (!before.sections.has(heading) && index < lastKept) {
      sections.push(
        `${section.trimEnd()}\n(Placed ${index ? `after ${headings[index - 1] || OPENING_TEXT}` : "first"}.)`,
      );
    } else {
      const earlier = before.sections.get(heading) ?? [];
      if (earlier.join("") !== section) {
        const single = heading && earlier.length === 1 && group.length === 1;
        sections.push((single && changedLines(earlier[0]!, section)) || section);
      }
    }
    before.sections.delete(heading);
  }
  for (const heading of before.sections.keys()) {
    sections.push(`${heading}\n(removed)`);
  }
  return sections;
}
