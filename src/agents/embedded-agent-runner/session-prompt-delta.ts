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

const LINES_CHANGED = "(Only these lines changed. The rest of this section still applies.)";
const REMOVED = "Removed: ";
const ADDED_AFTER = "Added after: ";
const LINE_REFERENCE_CHARS = 80;

const lineReference = (line: string) =>
  line.length > LINE_REFERENCE_CHARS ? `${truncateUtf16Safe(line, LINE_REFERENCE_CHARS)}…` : line;

/** Applies a section update that lists only changed lines; undefined when it doesn't fit the section. */
export function applyChangedLines(section: string, update: string): string | undefined {
  const [heading, marker, ...changes] = update.trimEnd().split("\n");
  const lines = section.trimEnd().split("\n");
  if (marker !== LINES_CHANGED || lines[0] !== heading) {
    return undefined;
  }
  let at: number | undefined;
  for (const change of changes) {
    const keyword = [REMOVED, ADDED_AFTER].find((candidate) => change.startsWith(candidate));
    if (!keyword) {
      if (at === undefined) {
        return undefined;
      }
      lines.splice(at, 0, change);
      at += 1;
      continue;
    }
    const reference = change.slice(keyword.length);
    const index = lines.findIndex((line) => lineReference(line) === reference);
    if (index < 0) {
      return undefined;
    }
    if (keyword === REMOVED) {
      lines.splice(index, 1);
    } else {
      at = index + 1;
    }
  }
  return lines.join("\n");
}

function changedLines(previous: string, current: string): string | undefined {
  const before = previous.trimEnd().split("\n");
  const after = current.trimEnd().split("\n");
  const kept = new Set(before);
  const wanted = new Set(after);
  const removed = before.filter((line) => !wanted.has(line));
  const changes = removed.map((line) => REMOVED + lineReference(line));
  for (const [index, line] of after.entries()) {
    if (kept.has(line)) {
      continue;
    }
    if (index > 0 && kept.has(after[index - 1]!)) {
      changes.push(ADDED_AFTER + lineReference(after[index - 1]!));
    }
    changes.push(line);
  }
  const update = [after[0], LINES_CHANGED, ...changes].join("\n");
  return update.length * 2 < current.length &&
    splitPromptSections(update).length === 1 &&
    !changes.some((line) => FENCE.test(line)) &&
    applyChangedLines(previous, update) === current.trimEnd()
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
      const earlier = before.sections.get(heading);
      if (earlier?.join("") !== section) {
        const single = heading && earlier?.length === 1 && group.length === 1;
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
