import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  REDACTED_FIELD_VALUE,
  SensitiveSnapshotValues,
  type FieldDescriptor,
  isSensitiveFieldDescriptor,
  SnapshotLabelFragments,
  VALUE_FIELD_ROLES,
} from "./sensitive-field-values.js";
import { INTERACTIVE_ROLES, STRUCTURAL_ROLES } from "./snapshot-roles.js";

type RoleRef = {
  role: string;
  name?: string;
  nth?: number;
};

export type RoleRefMap = Record<string, RoleRef>;

export type RoleSnapshotIdentityMode = "role" | "aria";

type RoleSnapshotStats = {
  lines: number;
  chars: number;
  refs: number;
  interactive: number;
};

export type RoleSnapshotResult<T extends RoleRef = RoleRef> = {
  snapshot: string;
  truncated?: boolean;
  refs: Record<string, T>;
  stats: RoleSnapshotStats;
  newElements?: number;
};

const ROLE_SNAPSHOT_TRUNCATION_MARKER = "[...TRUNCATED - page too large]";

export type RoleSnapshotOptions = {
  interactive?: boolean;
  maxDepth?: number;
  compact?: boolean;
};

export function findRoleSnapshotLineRef(line: string): string | undefined {
  return parseSnapshotLine(line)?.ref;
}

function isRoleSnapshotNodeLine(line: string): boolean {
  return parseSnapshotLine(line) !== null;
}

function getRoleSnapshotIdentityKey(
  ref: string,
  value: RoleRef,
  mode: RoleSnapshotIdentityMode,
): string {
  return mode === "aria" ? ref : `${value.role}\0${value.name ?? ""}\0${value.nth ?? 0}`;
}

export function getRoleSnapshotIdentityKeys<T extends RoleRef>(
  refs: Record<string, T>,
  mode: RoleSnapshotIdentityMode,
): Set<string> {
  return new Set(
    Object.entries(refs).map(([ref, value]) => getRoleSnapshotIdentityKey(ref, value, mode)),
  );
}

function normalizeSnapshotBudget(value: number | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value) || undefined
    : undefined;
}

function truncateRoleSnapshot(lines: readonly string[], maxChars: number, maxNodes?: number) {
  const marker =
    maxChars >= ROLE_SNAPSHOT_TRUNCATION_MARKER.length ? ROLE_SNAPSHOT_TRUNCATION_MARKER : "…";
  const full = lines.join("\n");
  if (
    full.length <= maxChars &&
    (maxNodes === undefined || lines.filter(isRoleSnapshotNodeLine).length <= maxNodes)
  ) {
    return { snapshot: full, lineCount: lines.length, truncated: false };
  }
  let prefix = "";
  let lineCount = 0;
  let nodeCount = 0;
  for (const line of lines) {
    const isNode = isRoleSnapshotNodeLine(line);
    if (isNode && maxNodes !== undefined && nodeCount >= maxNodes) {
      break;
    }
    const candidate = prefix ? `${prefix}\n${line}` : line;
    if (candidate.length + 2 + marker.length > maxChars) {
      break;
    }
    prefix = candidate;
    lineCount += 1;
    nodeCount += isNode ? 1 : 0;
  }
  return {
    snapshot: prefix ? `${prefix}\n\n${marker}` : marker,
    lineCount,
    truncated: true,
  };
}

export function finalizeRoleSnapshot<T extends RoleRef>(params: {
  snapshot: string;
  refs: Record<string, T>;
  maxChars?: number;
  limit?: number;
  delta?: {
    mode: RoleSnapshotIdentityMode;
    previousKeys?: ReadonlySet<string>;
  };
}): RoleSnapshotResult<T> {
  const maxChars = normalizeSnapshotBudget(params.maxChars);
  const maxNodes = normalizeSnapshotBudget(params.limit);
  const delta = params.delta;
  const previousKeys = delta?.previousKeys;
  const sourceLines = params.snapshot.split("\n");
  let lineRefs: (string | undefined)[] | undefined;
  let annotated = false;
  if (delta && previousKeys !== undefined) {
    lineRefs = sourceLines.map(findRoleSnapshotLineRef);
    const markedKeys = new Set<string>();
    for (const [index, line] of sourceLines.entries()) {
      const ref = lineRefs[index];
      const value = ref && Object.hasOwn(params.refs, ref) ? params.refs[ref] : undefined;
      if (!ref || !value) {
        continue;
      }
      const key = getRoleSnapshotIdentityKey(ref, value, delta.mode);
      if (previousKeys.has(key)) {
        continue;
      }
      sourceLines[index] = `${line} [new]`;
      markedKeys.add(key);
    }
    annotated = markedKeys.size > 0;
    if (annotated) {
      sourceLines.push(`${markedKeys.size} new element(s) since last snapshot`);
    }
  }
  const sourceSnapshot = annotated ? sourceLines.join("\n") : params.snapshot;
  const overCharBudget = maxChars !== undefined && sourceSnapshot.length > maxChars;
  const bounded =
    overCharBudget || maxNodes !== undefined
      ? truncateRoleSnapshot(sourceLines, maxChars ?? Number.POSITIVE_INFINITY, maxNodes)
      : undefined;
  const truncated = bounded?.truncated ?? false;
  const snapshot = bounded?.snapshot ?? sourceSnapshot;
  const outputLines = truncated ? snapshot.split("\n") : sourceLines;
  const visibleRefs = new Set<string>();
  const visibleLineCount = bounded?.lineCount ?? sourceLines.length;
  for (let index = 0; index < visibleLineCount; index += 1) {
    const ref = lineRefs ? lineRefs[index] : findRoleSnapshotLineRef(sourceLines[index]!);
    if (ref) {
      visibleRefs.add(ref);
    }
  }
  const visibleEntries: Array<[string, T]> = [];
  const newKeys = previousKeys !== undefined ? new Set<string>() : undefined;
  let interactive = 0;
  for (const [ref, value] of Object.entries(params.refs)) {
    if (!visibleRefs.has(ref)) {
      continue;
    }
    visibleEntries.push([ref, value]);
    if (INTERACTIVE_ROLES.has(value.role)) {
      interactive += 1;
    }
    if (newKeys && delta && previousKeys !== undefined) {
      const key = getRoleSnapshotIdentityKey(ref, value, delta.mode);
      if (!previousKeys.has(key)) {
        newKeys.add(key);
      }
    }
  }
  const refs = Object.fromEntries(visibleEntries);
  const newElements = newKeys?.size;
  const stats: RoleSnapshotStats = {
    lines: snapshot ? outputLines.length : 0,
    chars: snapshot.length,
    refs: visibleEntries.length,
    interactive,
  };
  const result = {
    snapshot,
    refs,
    stats,
    ...(newElements !== undefined ? { newElements } : {}),
  };
  return truncated ? { ...result, truncated: true } : result;
}

function getIndentLevel(line: string): number {
  return Math.floor((line.length - line.trimStart().length) / 2);
}

function parseSnapshotLine(line: string) {
  const entry = line.match(/^(\s*-\s+)(.*)$/s);
  if (!entry) {
    return null;
  }
  const prefix = entry[1]!;
  const content = entry[2]!;
  const quoted = content.match(/^'((?:[^']|'')*)'(.*)$/s);
  const key = quoted ? quoted[1]!.replaceAll("''", "'") : content;
  const match = key.match(/^(\w+)(?:\s+("(?:\\.|[^"\\])*"))?(.*)$/s);
  if (!match) {
    return null;
  }
  const roleRaw = match[1]!;
  let nameToken = match[2];
  let suffix = match[3]!;
  if (nameToken === undefined && suffix.startsWith(" /")) {
    const header = quoted ? suffix : suffix.split(/:(?=\s|$)/, 1)[0]!;
    const literal = header.match(/^ (\/(?:.*\/)?)/s);
    if (literal) {
      nameToken = literal[1]!;
      suffix = suffix.slice(literal[0].length);
    }
  }
  const attributes = suffix.match(/^(?:\s+\[[^\][]*\])*/)?.[0];
  const attributesStart =
    line.length -
    (quoted ? quoted[2]!.length + 1 + suffix.replaceAll("'", "''").length : suffix.length);
  suffix += quoted?.[2] ?? "";
  const ref = attributes?.match(/\[ref=([^\][]+)\]/)?.[1];
  return {
    prefix,
    roleRaw,
    role: normalizeLowercaseStringOrEmpty(roleRaw),
    nameToken,
    ref,
    suffix,
    tail: suffix.slice(attributes?.length ?? 0),
    attributesStart,
  };
}

function decodeSnapshotName(nameToken: string | undefined): string | undefined {
  return nameToken?.startsWith('"') ? JSON.parse(nameToken) : nameToken;
}

function compactTree(lines: readonly string[]) {
  const entries: Array<{ line: string; keep: boolean; hasRef: boolean; indent: number }> = [];
  const stack: (typeof entries)[number][] = [];

  const finishEntry = () => {
    const current = stack.pop();
    if (!current) {
      return;
    }
    current.keep ||= current.hasRef;
    const parent = stack.at(-1);
    if (current.hasRef && parent) {
      parent.hasRef = true;
    }
  };

  for (const line of lines) {
    const indent = getIndentLevel(line);
    while (stack.length > 0) {
      const lastEntry = expectDefined(stack.at(-1), "non-empty role snapshot stack");
      if (lastEntry.indent < indent) {
        break;
      }
      finishEntry();
    }
    const hasRef = Boolean(findRoleSnapshotLineRef(line));
    const entry = {
      line,
      keep: hasRef || (line.includes(":") && !line.trimEnd().endsWith(":")),
      hasRef,
      indent,
    };
    entries.push(entry);
    stack.push(entry);
  }
  while (stack.length > 0) {
    finishEntry();
  }

  const compacted = entries
    .filter((entry) => entry.keep)
    .map((entry) => entry.line)
    .join("\n");
  return compacted || "(empty)";
}

export function parseRoleRef(raw: string): string | null {
  const trimmed = raw.trim();
  const normalized = trimmed.startsWith("@")
    ? trimmed.slice(1)
    : trimmed.startsWith("ref=")
      ? trimmed.slice(4)
      : trimmed;
  return /^(?:e\d+|\d{1,9})$/i.test(normalized) ? normalized : null;
}

function parseAiSnapshotRef(ref: string | undefined): string | null {
  return ref && /^(?:f\d+)?e\d+$|^\d{1,9}$/i.test(ref) ? ref : null;
}

export function prefixMainFrameAiRefs(snapshot: string): string {
  return snapshot
    .split("\n")
    .map((line) => {
      const parsed = line.includes("[ref=e") ? parseSnapshotLine(line) : null;
      return parsed?.ref && /^e\d+$/.test(parsed.ref)
        ? line.slice(0, parsed.attributesStart) +
            line.slice(parsed.attributesStart).replace("[ref=e", "[ref=f0e")
        : line;
    })
    .join("\n");
}

export function findAiSnapshotFrameRefs(raw: string): string[] {
  const frames: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.includes("iframe")) {
      continue;
    }
    const parsed = parseSnapshotLine(line);
    if (parsed?.role === "iframe" && parsed.tail === ":") {
      const ref = parseAiSnapshotRef(parsed.ref);
      if (ref) {
        frames.push(ref);
      }
    }
  }
  return frames;
}

function decodeSnapshotScalar(value: string): string {
  return value.startsWith('"')
    ? JSON.parse(
        value.replace(/\\\\|\\x([\da-f]{2})/gi, (escape, hex: string | undefined) =>
          hex ? `\\u00${hex}` : escape,
        ),
      )
    : value;
}

export async function redactAiSnapshotFieldValues(
  aiSnapshot: string,
  describeRef: (ref: string) => Promise<FieldDescriptor | null>,
  sensitive = new SensitiveSnapshotValues(),
  maskedLinkRefs?: Set<string>,
): Promise<string> {
  const lines = aiSnapshot.split("\n");
  const localNames = new Map<number, SensitiveSnapshotValues>();
  const ordinaryValueRows = new Set<number>();
  const fields: Array<{
    lineIndex: number;
    ref: string | null;
    fieldRole: string | undefined;
    values: Array<{ index: number; head: string }>;
  }> = [];
  for (const [index, line] of lines.entries()) {
    const parsed = parseSnapshotLine(line);
    if (!parsed) {
      continue;
    }
    const fieldRole = VALUE_FIELD_ROLES.has(parsed.role);
    if (!fieldRole && (!parsed.ref || !parsed.tail.startsWith(":"))) {
      continue;
    }
    const { tail } = parsed;
    const values: Array<{ index: number; head: string }> = [];
    if (/^: \S/.test(tail) && line.endsWith(tail)) {
      values.push({ index, head: line.slice(0, line.length - tail.length + 2) });
    } else if (tail === ":") {
      const childIndent = getIndentLevel(line) + 1;
      for (let child = index + 1; child < lines.length; child += 1) {
        const childIndentLevel = getIndentLevel(lines[child]!);
        if (childIndentLevel < childIndent) {
          break;
        }
        const text = lines[child]!.match(/^\s*- text: /);
        if (text && childIndentLevel === childIndent) {
          values.push({ index: child, head: text[0] });
        }
      }
    }
    if (values.length) {
      fields.push({
        lineIndex: index,
        ref: parseAiSnapshotRef(parsed.ref),
        fieldRole: fieldRole ? parsed.role : undefined,
        values,
      });
    }
  }
  await Promise.all(
    fields.map(async ({ lineIndex, ref, fieldRole, values }) => {
      const field = ref ? await describeRef(ref) : null;
      if (field && !isSensitiveFieldDescriptor(field)) {
        if (
          fieldRole &&
          fieldRole !== "combobox" &&
          (field.tagName === "INPUT" || field.tagName === "TEXTAREA")
        ) {
          for (const { index } of values) {
            ordinaryValueRows.add(index);
          }
        }
        return;
      }
      if (!field && !fieldRole) {
        return;
      }
      const matches = ref ? sensitive : new SensitiveSnapshotValues(sensitive);
      if (!ref) {
        localNames.set(lineIndex, matches);
      }
      for (const { index, head } of values) {
        const value = lines[index]!.slice(head.length);
        matches.add(decodeSnapshotScalar(value));
        lines[index] = `${head}${REDACTED_FIELD_VALUE}`;
      }
    }),
  );
  if (!sensitive.needsRedaction && !localNames.size) {
    return lines.join("\n");
  }
  const maskedControls = new Set<number>();
  const fragments = new SnapshotLabelFragments(sensitive);
  for (const [index, line] of lines.entries()) {
    const parsed = parseSnapshotLine(line);
    const depth = getIndentLevel(line);
    fragments.enter(depth, parsed?.role ?? "", Boolean(parsed?.nameToken));
    if (!parsed) {
      const placeholder = line.match(/^(\s*- \/placeholder: )(.+)$/s);
      if (placeholder) {
        const text = decodeSnapshotScalar(placeholder[2]!);
        if (sensitive.redact(text) !== text) {
          lines[index] = placeholder[1] + REDACTED_FIELD_VALUE;
        }
      }
      continue;
    }
    const { role, tail, nameToken } = parsed;
    const name = decodeSnapshotName(nameToken);
    if (name && nameToken) {
      const token = line.startsWith("'", parsed.prefix.length)
        ? nameToken.replaceAll("'", "''")
        : nameToken;
      const maskName = () => {
        if (INTERACTIVE_ROLES.has(role)) {
          maskedControls.add(index);
        }
        if (role === "link" && maskedLinkRefs) {
          const ref = parseAiSnapshotRef(parsed.ref);
          if (ref) {
            maskedLinkRefs.add(ref);
          }
        }
        lines[index] = lines[index]!.replace(token, JSON.stringify(REDACTED_FIELD_VALUE));
      };
      fragments.add(depth, name, maskName, role);
      if (
        sensitive.redact(name) !== name ||
        localNames.get(index)?.redact(name) === REDACTED_FIELD_VALUE
      ) {
        maskName();
      }
    }
    if (!ordinaryValueRows.has(index) && tail.startsWith(": ") && line.endsWith(tail)) {
      const text = decodeSnapshotScalar(tail.slice(2));
      const maskValue = () => {
        const current = lines[index]!;
        if (current.endsWith(tail)) {
          lines[index] = current.slice(0, current.length - tail.length + 2) + REDACTED_FIELD_VALUE;
        }
      };
      fragments.add(depth, text, maskValue);
      const masked = VALUE_FIELD_ROLES.has(role)
        ? sensitive.redactSelection(role, text)
        : sensitive.redact(text);
      if (masked !== text) {
        maskValue();
      }
    }
  }
  fragments.flush();
  // Names can be masked during fragment flush. Inherit that decision through
  // formatting, but start a fresh scope for every nested interactive control.
  if (maskedControls.size) {
    const controls: Array<{ depth: number; masked: boolean }> = [];
    for (const [index, line] of lines.entries()) {
      const depth = getIndentLevel(line);
      while (controls.length && controls.at(-1)!.depth >= depth) {
        controls.pop();
      }
      const parsed = parseSnapshotLine(line);
      if (!parsed) {
        continue;
      }
      const control = INTERACTIVE_ROLES.has(parsed.role);
      if (control) {
        controls.push({ depth, masked: maskedControls.has(index) });
      }
      if (!controls.at(-1)?.masked || ordinaryValueRows.has(index)) {
        continue;
      }
      const { tail, nameToken, prefix } = parsed;
      let maskedLine = line;
      if (tail.startsWith(": ") && line.endsWith(tail)) {
        maskedLine = line.slice(0, line.length - tail.length + 2) + REDACTED_FIELD_VALUE;
      }
      if (!control && nameToken) {
        const token = line.startsWith("'", prefix.length)
          ? nameToken.replaceAll("'", "''")
          : nameToken;
        maskedLine = maskedLine.replace(token, JSON.stringify(REDACTED_FIELD_VALUE));
      }
      lines[index] = maskedLine;
    }
  }
  return lines.join("\n");
}

export function buildRoleSnapshotFromAiSnapshot(
  aiSnapshot: string,
  suppliedOptions?: RoleSnapshotOptions,
): { snapshot: string; refs: RoleRefMap } {
  const options = suppliedOptions === undefined ? {} : suppliedOptions;
  const lines = aiSnapshot.split("\n");
  const refs: RoleRefMap = {};

  const out: string[] | undefined = suppliedOptions === undefined ? undefined : [];
  const ancestors: Array<{ indent: number; childDepth: number }> = [];
  for (const line of lines) {
    const indent = getIndentLevel(line);
    let parent = ancestors.at(-1);
    while (parent && parent.indent >= indent) {
      ancestors.pop();
      parent = ancestors.at(-1);
    }
    const depth = parent?.childDepth ?? 0;
    const parsed = parseSnapshotLine(line);
    if (parsed) {
      const wrapper = parsed.role === "generic" && !parsed.nameToken;
      ancestors.push({ indent, childDepth: depth + (wrapper ? 0 : 1) });
    }
    if (options.maxDepth !== undefined && depth > options.maxDepth) {
      continue;
    }

    if (!parsed) {
      if (!options.interactive) {
        out?.push(line);
      }
      continue;
    }
    const { role } = parsed;
    const name = decodeSnapshotName(parsed.nameToken);
    if (options.interactive) {
      const ref = parseAiSnapshotRef(parsed.ref);
      if (INTERACTIVE_ROLES.has(role) && ref) {
        refs[ref] = { role, ...(name ? { name } : {}) };
        let enhanced = `- ${parsed.roleRaw}`;
        if (name) {
          enhanced += ` ${JSON.stringify(name)}`;
        }
        enhanced += ` [ref=${ref}]`;
        enhanced += parsed.suffix.replace(` [ref=${ref}]`, "");
        out?.push(enhanced);
      }
      continue;
    }
    const isStructural = STRUCTURAL_ROLES.has(role);

    if (options.compact && isStructural && !name) {
      continue;
    }

    const ref = parseAiSnapshotRef(parsed.ref);
    if (ref) {
      refs[ref] = { role, ...(name ? { name } : {}) };
    }

    out?.push(line);
  }

  return {
    snapshot: options.interactive
      ? out!.join("\n") || "(no interactive elements)"
      : options.compact
        ? compactTree(out ?? lines)
        : (out ? out.join("\n") : aiSnapshot) || "(empty)",
    refs,
  };
}
