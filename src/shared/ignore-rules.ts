import { lstatSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { readRegularFileSync } from "@openclaw/fs-safe/advanced";
import { hasNodeErrorCode } from "@openclaw/fs-safe/path";
import ignore from "ignore";

const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];
const IGNORE_FILE_MAX_BYTES = 4 * 1024 * 1024;
const IGNORE_MATCHER_MAX_PATTERNS = 20_000;
const IGNORE_PATTERN_MAX_CHARS = 16 * 1024;
const IGNORE_MATCHER_MAX_PATTERN_CHARS = IGNORE_FILE_MAX_BYTES;
const OVERSIZED_IGNORE_FILE = Symbol("oversizedIgnoreFile");
const COMPLEX_IGNORE_FILE = Symbol("complexIgnoreFile");

export type IgnoreMatcher = Pick<ReturnType<typeof ignore>, "ignores">;

type IgnoreMatcherState = {
  matcher: ReturnType<typeof ignore>;
  excludedSubtrees: Set<string>;
  patternCount: number;
  patternChars: number;
};
const ignoreMatcherStates = new WeakMap<IgnoreMatcher, IgnoreMatcherState>();

function normalizeLiteralSubtreePath(pathname: string): string {
  const posixPath = normalizeNativePathSeparators(pathname);
  return posixPath.endsWith("/") ? posixPath.slice(0, -1) : posixPath;
}

function getIgnoreMatcherState(matcher?: IgnoreMatcher): IgnoreMatcherState {
  if (matcher) {
    const existing = ignoreMatcherStates.get(matcher);
    if (!existing) {
      throw new Error("addIgnoreRules requires a matcher returned by addIgnoreRules");
    }
    return existing;
  }
  const ownedMatcher = ignore();
  const state: IgnoreMatcherState = {
    matcher: ownedMatcher,
    excludedSubtrees: new Set<string>(),
    patternCount: 0,
    patternChars: 0,
  };
  ignoreMatcherStates.set(ownedMatcher, state);

  const originalIgnores = ownedMatcher.ignores.bind(ownedMatcher);
  ownedMatcher.ignores = (pathname: string) => {
    const ignored = originalIgnores(pathname);
    const normalized = normalizeLiteralSubtreePath(pathname).toLowerCase();
    for (const subtree of state.excludedSubtrees) {
      if (!subtree || normalized === subtree || normalized.startsWith(`${subtree}/`)) {
        return true;
      }
    }
    return ignored;
  };
  return state;
}

function addFailClosedSubtree(state: IgnoreMatcherState, prefix: string): void {
  const normalized = normalizeLiteralSubtreePath(prefix).toLowerCase();
  state.excludedSubtrees.add(normalized);
}

function parseIgnorePatterns(
  content: string,
  prefix: string,
  budget: { patterns: number; chars: number },
): { patterns: string[]; chars: number } | typeof COMPLEX_IGNORE_FILE {
  const patterns: string[] = [];
  let patternChars = 0;
  let lineStart = content.startsWith("\uFEFF") ? 1 : 0;

  while (lineStart <= content.length) {
    const newline = content.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? content.length : newline;
    const contentEnd = lineEnd > lineStart && content[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    const pattern = prefixIgnorePattern(content.slice(lineStart, contentEnd), prefix);
    if (pattern) {
      if (pattern.length > IGNORE_PATTERN_MAX_CHARS || patterns.length >= budget.patterns) {
        return COMPLEX_IGNORE_FILE;
      }
      patternChars += pattern.length;
      if (patternChars > budget.chars) {
        return COMPLEX_IGNORE_FILE;
      }
      patterns.push(pattern);
    }
    if (newline === -1) {
      break;
    }
    lineStart = newline + 1;
  }
  return { patterns, chars: patternChars };
}

export const normalizeNativePathSeparators = (pathValue: string) => pathValue.split(sep).join("/");

export function addIgnoreRules(dir: string, rootDir: string, ig?: IgnoreMatcher): IgnoreMatcher {
  const state = getIgnoreMatcherState(ig);
  const matcher = state.matcher;
  const relativeDir = relative(rootDir, dir);
  const prefix = relativeDir ? `${normalizeNativePathSeparators(relativeDir)}/` : "";

  for (const filename of IGNORE_FILE_NAMES) {
    const ignorePath = join(dir, filename);
    if (!lstatSync(ignorePath, { throwIfNoEntry: false })) {
      continue;
    }
    const content = readIgnoreFileContent(ignorePath);
    if (content === OVERSIZED_IGNORE_FILE) {
      addFailClosedSubtree(state, prefix);
      break;
    }
    const parsed = parseIgnorePatterns(content, prefix, {
      patterns: IGNORE_MATCHER_MAX_PATTERNS - state.patternCount,
      chars: IGNORE_MATCHER_MAX_PATTERN_CHARS - state.patternChars,
    });
    if (parsed === COMPLEX_IGNORE_FILE) {
      addFailClosedSubtree(state, prefix);
      break;
    }
    if (parsed.patterns.length > 0) {
      matcher.add(parsed.patterns);
      state.patternCount += parsed.patterns.length;
      state.patternChars += parsed.chars;
    }
  }
  return matcher;
}

function readIgnoreFileContent(ignorePath: string): string | typeof OVERSIZED_IGNORE_FILE {
  const resolvedPath = realpathSync(ignorePath);
  try {
    const { buffer } = readRegularFileSync({
      filePath: resolvedPath,
      maxBytes: IGNORE_FILE_MAX_BYTES,
    });
    return buffer.toString("utf-8");
  } catch (error) {
    if (hasNodeErrorCode(error, "too-large")) {
      return OVERSIZED_IGNORE_FILE;
    }
    throw error;
  }
}

function prefixIgnorePattern(line: string, prefix: string): string {
  if (!line.trim() || line.startsWith("#")) {
    return "";
  }

  const negated = line.startsWith("!");
  const pattern = negated ? line.slice(1) : line;
  const anchored = pattern.startsWith("/");
  const normalized = anchored ? pattern.slice(1) : pattern;
  const matchPattern = normalized.replace(/ +$/, "");
  if (!matchPattern) {
    return "";
  }
  const depthGlob = prefix && !anchored && !matchPattern.slice(0, -1).includes("/") ? "**/" : "";
  const literalPrefix = prefix.replace(/[\\*?[\]#!]/g, "\\$&");
  return (negated ? "!" : "") + (prefix ? `${literalPrefix}${depthGlob}${normalized}` : pattern);
}
