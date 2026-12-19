import path from "node:path";

type GlobMatcher = (value: string, pattern: string) => boolean;

function nonBrowserPattern(extension: string): string {
  return `!(*.browser.test.${extension}|!(*.test.${extension}))`;
}

export const nonBrowserTestBasenamePattern = nonBrowserPattern("{ts,tsx}");

export function resolveNonBrowserTestPattern(pattern: string): string | null {
  for (const extension of ["{ts,tsx}", "ts", "tsx"]) {
    const basename = nonBrowserPattern(extension);
    if (!pattern.endsWith(basename)) {
      continue;
    }
    const prefix = pattern.slice(0, -basename.length);
    if (prefix && !prefix.endsWith("/") && !prefix.endsWith("\\")) {
      return null;
    }
    return prefix + `!(*.browser).test.${extension}`;
  }
  return null;
}

export function filterFilesByPatterns(
  files: readonly string[],
  include: readonly string[],
  exclude: readonly string[],
  matchesGlob: GlobMatcher,
): string[] {
  const selected = new Set<string>();
  for (const pattern of include) {
    for (const file of files) {
      if (!selected.has(file) && matchesGlob(file, pattern)) {
        selected.add(file);
      }
    }
  }
  for (const pattern of exclude) {
    for (const file of selected) {
      if (matchesGlob(file, pattern)) {
        selected.delete(file);
      }
    }
  }
  return files.filter((file) => selected.has(file));
}

function literalPrefixForGlobPattern(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  const globIndex = normalized.search(/[?*[\]{}]/u);
  if (globIndex === -1) {
    return normalized;
  }
  const slashIndex = normalized.lastIndexOf("/", globIndex);
  return slashIndex === -1 ? "" : normalized.slice(0, slashIndex + 1);
}

function patternsCouldOverlap(value: string, pattern: string, matchesGlob: GlobMatcher): boolean {
  if (matchesGlob(value, pattern) || matchesGlob(pattern, value)) {
    return true;
  }

  const valuePrefix = literalPrefixForGlobPattern(value);
  const patternPrefix = literalPrefixForGlobPattern(pattern);
  return (
    patternPrefix === "" ||
    valuePrefix === "" ||
    valuePrefix.startsWith(patternPrefix) ||
    patternPrefix.startsWith(valuePrefix)
  );
}

function normalizeDirectoryTestPattern(pattern: string, includePatterns: string[]): string {
  return pattern.replace(
    /\.test\.\*$/u,
    includePatterns.some((include) => include.includes("tsx")) ? ".test.{ts,tsx}" : ".test.ts",
  );
}

/** Vitest applies the original CLI filters after this optional scan narrowing. */
export function narrowIncludePatterns(
  includePatterns: string[],
  candidatePatterns: string[] | null,
  matchesGlob: GlobMatcher,
): string[] | null {
  if (!candidatePatterns) {
    return null;
  }

  const narrowed = new Set<string>();
  for (const candidate of candidatePatterns) {
    const isLiteral = !/[?*[\]{}]/u.test(candidate);
    const directoryCandidate = normalizeDirectoryTestPattern(candidate, includePatterns);
    const candidateRoot = directoryTestPatternRoot(directoryCandidate);
    for (const laneScope of includePatterns) {
      if (isLiteral) {
        if (matchesGlob(candidate, laneScope)) {
          narrowed.add(candidate);
        }
      } else if (isPlainRepoRelativePath(laneScope)) {
        if (matchesGlob(laneScope, candidate)) {
          narrowed.add(laneScope);
        }
      } else if (patternsCouldOverlap(candidate, laneScope, matchesGlob)) {
        const ownerRoot = directoryTestPatternRoot(laneScope);
        if (candidateRoot !== null && ownerRoot !== null && isAtOrUnder(candidateRoot, ownerRoot)) {
          for (const pattern of intersectTestExtensions(directoryCandidate, laneScope) ?? [
            laneScope,
          ]) {
            narrowed.add(pattern);
          }
        } else {
          for (const pattern of intersectTestExtensions(laneScope, candidate) ?? [laneScope]) {
            narrowed.add(pattern);
          }
        }
      }
    }
  }
  return [...narrowed];
}

export function isPlainRepoRelativePath(value: string): boolean {
  if (!/^[A-Za-z0-9_./-]+$/u.test(value) || path.isAbsolute(value)) {
    return false;
  }
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function directoryTestPatternRoot(value: string): string | null {
  const normalized = value.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  const suffix = normalized.match(/(?:^|\/)\*\*\/\*(?:\.e2e)?\.test\.(?:tsx?|\{ts,tsx\})$/u)?.[0];
  if (suffix === normalized) {
    return "";
  }
  if (!suffix) {
    return null;
  }
  const root = normalized.slice(0, -suffix.length);
  return isPlainRepoRelativePath(root) ? root : null;
}

function isAtOrUnder(value: string, root: string): boolean {
  return root === "" || value === root || value.startsWith(`${root}/`);
}

function patternIsFullyUnderDirectory(pattern: string, root: string): boolean {
  const normalized = pattern.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  const testPattern = resolveNonBrowserTestPattern(normalized) ?? normalized;
  if (!/\.test\.(?:tsx?|\{ts,tsx\})$/u.test(testPattern)) {
    return false;
  }
  const literalPrefix = literalPrefixForGlobPattern(testPattern).replace(/\/+$/u, "");
  return isAtOrUnder(literalPrefix, root);
}

function intersectDirectoryTestPattern(
  includePatterns: string[],
  candidatePattern: string,
  matchesGlob: GlobMatcher,
): string[] | null {
  const candidateRoot = directoryTestPatternRoot(candidatePattern);
  if (candidateRoot === null) {
    const containingPatterns = includePatterns.filter((pattern) => {
      const includeRoot = directoryTestPatternRoot(pattern);
      return includeRoot !== null && patternIsFullyUnderDirectory(candidatePattern, includeRoot);
    });
    if (containingPatterns.length === 0) {
      return includePatterns.some((pattern) =>
        patternsCouldOverlap(candidatePattern, pattern, matchesGlob),
      )
        ? null
        : [];
    }
    const intersections: string[] = [];
    for (const pattern of containingPatterns) {
      const intersection = intersectTestExtensions(candidatePattern, pattern);
      if (intersection === null) {
        return null;
      }
      intersections.push(...intersection);
    }
    return [...new Set(intersections)];
  }

  const result: string[] = [];
  let hasAmbiguousOverlap = false;
  for (const includePattern of includePatterns) {
    const includeRoot = directoryTestPatternRoot(includePattern);
    if (includeRoot !== null && isAtOrUnder(candidateRoot, includeRoot)) {
      const intersection = intersectTestExtensions(candidatePattern, includePattern);
      if (intersection === null) {
        hasAmbiguousOverlap = true;
        continue;
      }
      if (intersection.includes(candidatePattern)) {
        return intersection;
      }
      result.push(...intersection);
    } else if (patternIsFullyUnderDirectory(includePattern, candidateRoot)) {
      const intersection = intersectTestExtensions(includePattern, candidatePattern);
      if (intersection === null) {
        hasAmbiguousOverlap = true;
      } else {
        result.push(...intersection);
      }
    } else if (patternsCouldOverlap(candidatePattern, includePattern, matchesGlob)) {
      hasAmbiguousOverlap = true;
    }
  }
  if (hasAmbiguousOverlap) {
    return null;
  }
  return [...new Set(result)];
}

function intersectTestExtensions(pattern: string, constraint: string): string[] | null {
  let selectedPattern = pattern;
  // A broader directory glob must retain the E2E owner's file kind.
  if (
    /\.e2e\.test\.(?:tsx?|\{ts,tsx\})$/u.test(constraint) &&
    !/\.e2e\.test\.(?:tsx?|\{ts,tsx\})$/u.test(selectedPattern)
  ) {
    const narrowed = selectedPattern.replace(
      /(^|\/)([A-Za-z0-9_.-]*)\*\.test\.(?=(?:tsx?|\{ts,tsx\})$)/u,
      (_match, separator: string, prefix: string) => {
        const overlap = prefix.match(/\.(?:e(?:2(?:e)?)?)?$/u)?.[0];
        const basename = overlap
          ? `{${prefix}*,${prefix.slice(0, -overlap.length)}}`
          : `${prefix}*`;
        return `${separator}${basename}.e2e.test.`;
      },
    );
    if (narrowed === selectedPattern) {
      return null;
    }
    selectedPattern = narrowed;
  }
  const normalized = resolveNonBrowserTestPattern(selectedPattern) ?? selectedPattern;
  const suffix = /\.test\.(tsx?|\{ts,tsx\})$/u;
  const extension = normalized.match(suffix)?.[1];
  const allowed = (resolveNonBrowserTestPattern(constraint) ?? constraint).match(suffix)?.[1];
  if (!extension || !allowed || allowed === "{ts,tsx}" || extension === allowed) {
    return [selectedPattern];
  }
  if (extension !== "{ts,tsx}") {
    return [];
  }
  return [
    resolveNonBrowserTestPattern(selectedPattern)
      ? selectedPattern.slice(0, -nonBrowserTestBasenamePattern.length) + nonBrowserPattern(allowed)
      : selectedPattern.replace(suffix, `.test.${allowed}`),
  ];
}

export function intersectIncludePatterns(
  includePatterns: string[],
  candidatePatterns: string[] | null,
  matchesGlob: GlobMatcher,
  rootDir = process.cwd(),
): string[] | null {
  if (!candidatePatterns) {
    return null;
  }

  const normalize = (requested: string) => {
    const relative = path.isAbsolute(requested) ? path.relative(rootDir, requested) : requested;
    return !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)
      ? relative.replaceAll("\\", "/").replace(/^(?:\.\/+)+/u, "")
      : requested;
  };
  const normalizedIncludes = includePatterns.map(normalize);
  const literalIncludes = new Set(normalizedIncludes.filter(isPlainRepoRelativePath));
  const globIncludes = normalizedIncludes.filter((pattern) => !isPlainRepoRelativePath(pattern));
  const result: string[] = [];
  for (const candidate of candidatePatterns.map(normalize)) {
    if (!isPlainRepoRelativePath(candidate)) {
      result.push(...[...literalIncludes].filter((include) => matchesGlob(include, candidate)));
      if (globIncludes.length === 0) {
        continue;
      }
      const globCandidate = normalizeDirectoryTestPattern(candidate, globIncludes);
      if (globIncludes.includes(globCandidate)) {
        result.push(globCandidate);
        continue;
      }
      const intersection = intersectDirectoryTestPattern(globIncludes, globCandidate, matchesGlob);
      if (!intersection) {
        throw new Error(`cannot safely intersect non-literal include path: ${candidate}`);
      }
      result.push(...intersection);
      continue;
    }
    if (
      literalIncludes.has(candidate) ||
      globIncludes.some((include) => matchesGlob(candidate, include))
    ) {
      result.push(candidate);
    }
  }

  return [...new Set(result)];
}
