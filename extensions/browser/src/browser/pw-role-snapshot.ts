import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { REDACTED_FIELD_VALUE, VALUE_FIELD_ROLES } from "./sensitive-field-values.js";
import { INTERACTIVE_ROLES, STRUCTURAL_ROLES } from "./snapshot-roles.js";

type RoleRef = {
  role: string;
  name?: string;
  /** Index used only when role+name duplicates exist. */
  nth?: number;
};

export type RoleRefMap = Record<string, RoleRef>;

/** Identity strategy used to compare consecutive ref-bearing snapshots. */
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
  /** Only include interactive elements (buttons, links, inputs, etc.). */
  interactive?: boolean;
  /** Maximum depth to include (0 = root only). */
  maxDepth?: number;
  /** Remove unnamed structural elements and empty branches. */
  compact?: boolean;
};

/** Read formatter-owned refs without interpreting names or scalar page content. */
export function findRoleSnapshotLineRef(line: string): string | undefined {
  return parseSnapshotLine(line)?.ref;
}

function getRoleSnapshotIdentityKey(
  ref: string,
  value: RoleRef,
  mode: RoleSnapshotIdentityMode,
): string {
  return mode === "aria" ? ref : `${value.role}\0${value.name ?? ""}\0${value.nth ?? 0}`;
}

/** Build the stable identity set used for per-tab snapshot deltas. */
export function getRoleSnapshotIdentityKeys<T extends RoleRef>(
  refs: Record<string, T>,
  mode: RoleSnapshotIdentityMode,
): Set<string> {
  // Duplicate role+name elements are identified positionally by nth, so insertion can mark a
  // sibling duplicate. This is acceptable: they are actor-indistinguishable without DOM backing.
  return new Set(
    Object.entries(refs).map(([ref, value]) => getRoleSnapshotIdentityKey(ref, value, mode)),
  );
}

function truncateRoleSnapshot(lines: readonly string[], maxChars: number) {
  const marker =
    maxChars >= ROLE_SNAPSHOT_TRUNCATION_MARKER.length ? ROLE_SNAPSHOT_TRUNCATION_MARKER : "…";
  let prefix = "";
  let lineCount = 0;
  for (const line of lines) {
    const candidate = prefix ? `${prefix}\n${line}` : line;
    if (candidate.length + 2 + marker.length > maxChars) {
      break;
    }
    prefix = candidate;
    lineCount += 1;
  }
  return { snapshot: prefix ? `${prefix}\n\n${marker}` : marker, lineCount };
}

/** Apply the final output budget, then keep only refs present on complete output lines. */
export function finalizeRoleSnapshot<T extends RoleRef>(params: {
  snapshot: string;
  refs: Record<string, T>;
  maxChars?: number;
  delta?: {
    mode: RoleSnapshotIdentityMode;
    previousKeys?: ReadonlySet<string>;
  };
}): RoleSnapshotResult<T> {
  const normalizedMaxChars =
    typeof params.maxChars === "number" && Number.isFinite(params.maxChars) && params.maxChars > 0
      ? Math.floor(params.maxChars)
      : undefined;
  const maxChars = normalizedMaxChars && normalizedMaxChars > 0 ? normalizedMaxChars : undefined;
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
  const truncated = maxChars !== undefined && sourceSnapshot.length > maxChars;
  const bounded = truncated ? truncateRoleSnapshot(sourceLines, maxChars) : undefined;
  const snapshot = bounded?.snapshot ?? sourceSnapshot;
  const outputLines = truncated ? snapshot.split("\n") : sourceLines;
  const visibleRefs = new Set<string>();
  // Delta suffixes and the truncation marker cannot introduce formatter-owned refs.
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
  // Playwright JSON-encodes names, then single-quotes YAML keys when required.
  // Keep the token lexical here: the shared finalizer also consumes MCP text.
  const quoted = content.match(/^'((?:[^']|'')*)'(.*)$/s);
  const key = quoted ? quoted[1]!.replaceAll("''", "'") : content;
  const match = key.match(/^(\w+)(?:\s+("(?:\\.|[^"\\])*"))?(.*)$/s);
  if (!match) {
    return null;
  }
  const roleRaw = match[1]!;
  let nameToken = match[2];
  let suffix = match[3]!;
  // Slash-delimited names are emitted literally outside codegen mode. An
  // unquoted YAML value cannot be part of that name (even if it contains '/').
  if (nameToken === undefined && suffix.startsWith(" /")) {
    const header = quoted ? suffix : suffix.split(/:(?=\s|$)/, 1)[0]!;
    const literal = header.match(/^ (\/(?:.*\/)?)/s);
    if (literal) {
      nameToken = literal[1]!;
      suffix = suffix.slice(literal[0].length);
    }
  }
  // Only consecutive bracket attributes inside the key belong to the formatter.
  // Values, descriptions, nested brackets, and the quoted key's tail are page text.
  const attributes = suffix.match(/^(?:\s+\[[^\][]*\])*/)?.[0];
  const ref = attributes?.match(/\[ref=([^\][]+)\]/)?.[1];
  const attributesStart =
    line.length -
    (quoted ? quoted[2]!.length + 1 + suffix.replaceAll("'", "''").length : suffix.length);
  return {
    attributesStart,
    prefix,
    roleRaw,
    role: normalizeLowercaseStringOrEmpty(roleRaw),
    nameToken,
    ref,
    suffix: suffix + (quoted?.[2] ?? ""),
  };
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
  // Playwright's page-wide AI snapshots qualify element refs with a frame seq.
  return ref && /^(?:f\d+)?e\d+$|^\d{1,9}$/i.test(ref) ? ref : null;
}

/**
 * Mask form field values in a Playwright AI snapshot. Playwright prints every input value and
 * renders password inputs as plain textboxes, either inline (`- textbox [ref=e1]: value`) or as
 * a `- text:` child when the field also has props such as a placeholder. A valued field line
 * without a ref is masked because nothing can prove the field safe.
 */
export async function redactAiSnapshotFieldValues(
  aiSnapshot: string,
  isSensitiveRef: (ref: string) => Promise<boolean>,
): Promise<string> {
  const lines = aiSnapshot.split("\n");
  const fields: Array<{ ref: string | null; values: Array<{ index: number; head: string }> }> = [];
  for (const [index, line] of lines.entries()) {
    const parsed = parseSnapshotLine(line);
    if (!parsed || !VALUE_FIELD_ROLES.has(parsed.role)) {
      continue;
    }
    // Formatter attributes sit between the key and the value; the rest is page text.
    const attributes = parsed.suffix.match(/^(?:\s+\[[^\][]*\])*/)?.[0] ?? "";
    const tail = parsed.suffix.slice(attributes.length);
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
      fields.push({ ref: parseAiSnapshotRef(parsed.ref), values });
    }
  }
  await Promise.all(
    fields.map(async ({ ref, values }) => {
      if (ref && !(await isSensitiveRef(ref))) {
        return;
      }
      for (const { index, head } of values) {
        lines[index] = `${head}${REDACTED_FIELD_VALUE}`;
      }
    }),
  );
  return lines.join("\n");
}

/**
 * Build a role snapshot from Playwright's AI snapshot output while preserving Playwright's own
 * aria-ref ids (e.g. ref=e13). This makes the refs self-resolving across calls.
 */
export function buildRoleSnapshotFromAiSnapshot(
  aiSnapshot: string,
  suppliedOptions?: RoleSnapshotOptions,
): { snapshot: string; refs: RoleRefMap } {
  const options = suppliedOptions === undefined ? {} : suppliedOptions;
  const lines = aiSnapshot.split("\n");
  const refs: RoleRefMap = {};

  const out: string[] | undefined = suppliedOptions === undefined ? undefined : [];
  // Unnamed generic wrappers don't count toward maxDepth, matching CDP role snapshots.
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
