/**
 * Config includes: $include directive for modular configs
 *
 * @example
 * ```json5
 * {
 *   "$include": "./base.json5",           // single file
 *   "$include": ["./a.json5", "./b.json5"] // merge multiple
 * }
 * ```
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { canUseRootFileOpen, openRootFileSync } from "../infra/boundary-file-read.js";
import { mergeDeep as mergeDeepValues } from "../infra/deep-merge.js";
import { isMissingPathError } from "../infra/errno.js";
import {
  canonicalizeContainmentRootSync,
  realpathViaExistingPrefixSync,
} from "../infra/path-containment.js";
import { isPathInside } from "../security/scan-paths.js";
import { isPlainObject } from "../utils.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";

export const INCLUDE_KEY = "$include";
export const MAX_INCLUDE_DEPTH = 10;
/**
 * Total include files one resolution may load. Depth and cycle checks bound one
 * chain, but a file may include the same child many times, and each repeat
 * re-reads and re-merges that whole subtree, so the work grows as fan-out^depth.
 */
export const MAX_INCLUDE_FILE_LOADS = 1024;

// Container traversal inside one document runs on an explicit work stack, so
// document depth costs heap instead of call frames; only the $include file
// chain keeps a nesting budget (MAX_INCLUDE_DEPTH) plus cycle detection.
const MAX_INCLUDE_FILE_BYTES = 2 * 1024 * 1024;

/** Maximum length for $include path and resolved path (CWE-22 hardening). */
const MAX_INCLUDE_PATH_LENGTH = 4096;

export function hashConfigIncludeRaw(raw: string | null): string {
  const hash = crypto.createHash("sha256");
  if (raw === null) {
    hash.update("missing");
  } else {
    hash.update("present\0");
    hash.update(raw, "utf-8");
  }
  return hash.digest("hex");
}

/** Resolve an include write target through its current ancestors and allowed roots. */
export function resolveConfigIncludeWritePath(params: {
  configPath: string;
  includePath: string;
  allowedRoots?: readonly string[];
}): string {
  const resolvedPath = path.normalize(path.resolve(params.includePath));
  const roots = [path.dirname(params.configPath), ...(params.allowedRoots ?? [])]
    .filter((root) => path.isAbsolute(root))
    .map((root) => path.normalize(root));
  // The canonical spelling decides; the lexical check only picks the clearer error message.
  const canonical = realpathViaExistingPrefixSync(resolvedPath);
  const canonicalPath = canonical ? path.normalize(canonical) : undefined;
  const realRoots = roots.map((root) => path.normalize(canonicalizeContainmentRootSync(root)));
  const canonicalInside =
    canonicalPath !== undefined && realRoots.some((root) => isPathInside(root, canonicalPath));
  if (!canonicalInside && !roots.some((root) => isPathInside(root, resolvedPath))) {
    throw new ConfigIncludeError(
      `Include write path escapes config directory: ${params.includePath}`,
      params.includePath,
    );
  }
  if (!canonicalInside || canonicalPath === undefined) {
    throw new ConfigIncludeError(
      `Include write path resolves outside config directory (symlink): ${params.includePath}`,
      params.includePath,
    );
  }
  return canonicalPath;
}

/**
 * Whether an include target canonically resolves inside the config directory.
 * Write eligibility must use the canonical form: a symlink beneath the config
 * directory can point at an external OPENCLAW_INCLUDE_ROOTS file that reads
 * accept but the guarded include writer rejects.
 */
export function isInternalIncludeWriteTarget(params: {
  configPath: string;
  includePath: string;
}): boolean {
  const resolvedPath = path.normalize(path.resolve(params.includePath));
  const configDir = path.normalize(path.dirname(path.resolve(params.configPath)));
  const canonicalPath = realpathViaExistingPrefixSync(resolvedPath);
  return (
    canonicalPath !== undefined &&
    isPathInside(
      path.normalize(canonicalizeContainmentRootSync(configDir)),
      path.normalize(canonicalPath),
    )
  );
}

export type IncludeResolver = {
  /** Projects archived paths before the normal containment and file-open checks. */
  mapPath?: (absolutePath: string) => string;
  readFile: (path: string) => string;
  readFileWithGuards?: (params: IncludeFileReadParams) => string;
  parseJson: (raw: string) => unknown;
  /** Reports lexically contained paths before canonical/open checks for watcher repair flows. */
  onLexicalPath?: (resolvedPath: string) => void;
  /** Reports the resolved value and exact authored ownership of an include. */
  onIncludeResolved?: (event: ConfigIncludeResolutionEvent) => void;
};

export type ConfigIncludeOwnership = {
  path: readonly string[];
  kind: "single" | "multiple";
  hasSiblingOverrides: boolean;
  /** Whether the authored include sits at or below an actual array entry; absent means false. */
  hasArrayAncestor?: boolean;
  targetPath?: string;
  targetPaths?: readonly string[];
};

export type ConfigIncludeResolutionEvent = ConfigIncludeOwnership & { value: unknown };

type IncludeFileReadParams = {
  includePath: string;
  resolvedPath: string;
  rootRealDir: string;
  ioFs?: typeof fs;
  maxBytes?: number;
  onResolvedPath?: (resolvedPath: string) => void;
};

type IncludeRoot = {
  rootDir: string;
  rootRealDir: string;
};

type IncludeBoundary = {
  readonly configRoot: IncludeRoot;
  readonly allowedRoots: ReadonlyArray<IncludeRoot>;
};

type ResolveConfigIncludesOptions = {
  /**
   * Additional directories outside the config directory that `$include` paths
   * may resolve into. Typically populated from `OPENCLAW_INCLUDE_ROOTS`.
   * Each entry must be an absolute path; symlinks are resolved before the
   * containment check, consistent with the config-directory boundary check.
   */
  allowedRoots?: ReadonlyArray<string>;
};

type TraversalContext = {
  basePath: string;
  /** Include chain from the root document to this one, for cycle detection. */
  visited: ReadonlySet<string>;
  depth: number;
};

/** Lexical path as a linked list, so per-frame cost stays O(1) at any depth. */
type IncludePathLink = {
  parent: IncludePathLink | null;
  key: string;
};

type TraversalYield = {
  value: unknown;
  pathLink: IncludePathLink | null;
  hasArrayAncestor: boolean;
  context: TraversalContext;
};

function isConfigContainer(value: unknown): value is unknown[] | Record<string, unknown> {
  return Array.isArray(value) || isPlainObject(value);
}

function includeLogicalPath(link: IncludePathLink | null): string[] {
  const parts: string[] = [];
  for (let current = link; current; current = current.parent) {
    parts.push(current.key);
  }
  return parts.toReversed();
}

export class ConfigIncludeError extends Error {
  constructor(
    message: string,
    public readonly includePath: string,
    public override readonly cause?: Error,
    public readonly parseErrorPath?: string,
  ) {
    super(message);
    this.name = "ConfigIncludeError";
  }
}

/** File access failed; the included configuration has not been validated. */
export class ConfigIncludeReadError extends ConfigIncludeError {
  override name = "ConfigIncludeReadError";
}

export class CircularIncludeError extends ConfigIncludeError {
  constructor(public readonly chain: string[]) {
    super(
      `Circular include detected: ${chain.join(" -> ")}`,
      expectDefined(chain[chain.length - 1], "chain entry at chain.length 1"),
    );
    this.name = "CircularIncludeError";
  }
}

/** Deep merge: arrays concatenate, objects merge recursively, primitives: source wins */
function deepMerge(target: unknown, source: unknown): unknown {
  return mergeDeepValues(target, source, { arrays: "concat", undefinedValues: "replace" });
}

class IncludeProcessor {
  private fileLoads = 0;

  constructor(
    private basePath: string,
    private resolver: IncludeResolver,
    private readonly boundary: IncludeBoundary,
    private readonly rootProjectionKeys?: ReadonlySet<string>,
  ) {}

  private get rootDir(): string {
    return this.boundary.configRoot.rootDir;
  }

  // Suspend child traversals on the heap so config depth cannot exhaust the call stack.
  process(obj: unknown): unknown {
    const stack: Array<Generator<TraversalYield, unknown, unknown>> = [];
    let current = this.traverseValue(obj, null, false, {
      basePath: this.basePath,
      visited: new Set([path.normalize(this.basePath)]),
      depth: 0,
    });
    let delivered: unknown = undefined;
    for (;;) {
      const step = current.next(delivered);
      if (step.done) {
        const parent = stack.pop();
        if (!parent) {
          return step.value;
        }
        delivered = step.value;
        current = parent;
        continue;
      }
      stack.push(current);
      current = this.traverseValue(
        step.value.value,
        step.value.pathLink,
        step.value.hasArrayAncestor,
        step.value.context,
      );
    }
  }

  private *traverseValue(
    value: unknown,
    pathLink: IncludePathLink | null,
    hasArrayAncestor: boolean,
    context: TraversalContext,
  ): Generator<TraversalYield, unknown, unknown> {
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      for (const [index, item] of value.entries()) {
        result.push(
          isConfigContainer(item)
            ? yield {
                value: item,
                pathLink: { parent: pathLink, key: String(index) },
                hasArrayAncestor: true,
                context,
              }
            : item,
        );
      }
      return result;
    }

    if (!isPlainObject(value)) {
      return value;
    }

    if (!(INCLUDE_KEY in value)) {
      const isRoot = pathLink === null;
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        if (isRoot && this.rootProjectionKeys && !this.rootProjectionKeys.has(key)) {
          continue;
        }
        result[key] = isConfigContainer(entry)
          ? yield { value: entry, pathLink: { parent: pathLink, key }, hasArrayAncestor, context }
          : entry;
      }
      return result;
    }

    return yield* this.traverseInclude(value, pathLink, hasArrayAncestor, context);
  }

  private *traverseInclude(
    obj: Record<string, unknown>,
    pathLink: IncludePathLink | null,
    hasArrayAncestor: boolean,
    context: TraversalContext,
  ): Generator<TraversalYield, unknown, unknown> {
    const includeValue = obj[INCLUDE_KEY];
    const isRoot = pathLink === null;
    const siblingKeys = Object.keys(obj).filter(
      (key) =>
        key !== INCLUDE_KEY &&
        (!isRoot || !this.rootProjectionKeys || this.rootProjectionKeys.has(key)),
    );

    const multiple = Array.isArray(includeValue);
    if (!multiple && typeof includeValue !== "string") {
      throw new ConfigIncludeError(
        `Invalid $include value: expected string or array of strings, got ${typeof includeValue}`,
        String(includeValue),
      );
    }
    const entries: Array<{ value: unknown; targetPath: string }> = [];
    for (const item of multiple ? includeValue : [includeValue]) {
      if (typeof item !== "string") {
        throw new ConfigIncludeError(
          `Invalid $include array item: expected string, got ${typeof item}`,
          String(item),
        );
      }
      const loaded = this.loadFileSync(item, context);
      entries.push({
        value: yield {
          value: loaded.parsed,
          pathLink,
          hasArrayAncestor,
          context: loaded.nestedContext,
        },
        targetPath: loaded.resolvedPath,
      });
    }
    const included = multiple
      ? entries.reduce<unknown>((current, entry) => deepMerge(current, entry.value), {})
      : entries[0]!.value;

    this.resolver.onIncludeResolved?.({
      path: includeLogicalPath(pathLink),
      value: included,
      kind: multiple ? "multiple" : "single",
      hasSiblingOverrides: siblingKeys.length > 0,
      hasArrayAncestor,
      ...(multiple
        ? { targetPaths: entries.map((entry) => entry.targetPath) }
        : { targetPath: entries[0]!.targetPath }),
    });

    if (siblingKeys.length === 0) {
      return included;
    }

    if (!isPlainObject(included)) {
      throw new ConfigIncludeError(
        "Sibling keys require included content to be an object",
        typeof includeValue === "string" ? includeValue : INCLUDE_KEY,
      );
    }

    const rest: Record<string, unknown> = {};
    for (const key of siblingKeys) {
      const sibling = obj[key];
      rest[key] = isConfigContainer(sibling)
        ? yield { value: sibling, pathLink: { parent: pathLink, key }, hasArrayAncestor, context }
        : sibling;
    }
    return deepMerge(included, rest);
  }

  private loadFileSync(
    includePath: string,
    context: TraversalContext,
  ): { parsed: unknown; resolvedPath: string; nestedContext: TraversalContext } {
    const { resolvedPath, root } = this.resolvePath(includePath, context);

    if (context.visited.has(resolvedPath)) {
      throw new CircularIncludeError([...context.visited, resolvedPath]);
    }
    if (context.depth >= MAX_INCLUDE_DEPTH) {
      throw new ConfigIncludeError(
        `Maximum include depth (${MAX_INCLUDE_DEPTH}) exceeded at: ${includePath}`,
        includePath,
      );
    }
    if (this.fileLoads >= MAX_INCLUDE_FILE_LOADS) {
      throw new ConfigIncludeError(
        `Maximum include file loads (${MAX_INCLUDE_FILE_LOADS}) exceeded at: ${includePath}. ` +
          "Each repeated $include entry loads its file again, and arrays from every load are " +
          "concatenated. Combine the included files into fewer files that give the same merged " +
          "config, keeping array entries from every load in order, then rerun openclaw config validate.",
        includePath,
      );
    }
    this.fileLoads += 1;

    const raw = this.readFile(includePath, resolvedPath, root);
    const parsed = this.parseFile(includePath, resolvedPath, raw);

    return {
      parsed,
      resolvedPath,
      nestedContext: {
        basePath: resolvedPath,
        visited: new Set([...context.visited, resolvedPath]),
        depth: context.depth + 1,
      },
    };
  }

  private resolvePath(
    includePath: string,
    context: TraversalContext,
  ): { resolvedPath: string; root: IncludeRoot } {
    if (includePath.includes("\0")) {
      throw new ConfigIncludeError("Include path must not contain null bytes", includePath);
    }
    if (includePath.length >= MAX_INCLUDE_PATH_LENGTH) {
      throw new ConfigIncludeError(
        `Include path exceeds maximum length (${MAX_INCLUDE_PATH_LENGTH} characters)`,
        includePath,
      );
    }

    const configDir = path.dirname(context.basePath);
    const resolved = path.isAbsolute(includePath)
      ? includePath
      : path.resolve(configDir, includePath);
    const normalized = path.normalize(this.resolver.mapPath?.(resolved) ?? resolved);

    if (normalized.length >= MAX_INCLUDE_PATH_LENGTH) {
      throw new ConfigIncludeError(
        `Resolved include path exceeds maximum length (${MAX_INCLUDE_PATH_LENGTH} characters)`,
        includePath,
      );
    }

    // SECURITY: Reject paths outside the config directory and any caller-allowed
    // roots (CWE-22: Path Traversal). Allowed roots come from
    // OPENCLAW_INCLUDE_ROOTS and let operators opt into shared include trees
    // without weakening the default lock-down.
    // An aliased spelling of an in-root path matches through its canonical form; the realpath
    // recheck below still decides for existing files.
    const canonicalInclude = realpathViaExistingPrefixSync(normalized);
    const lexicalMatch =
      this.findContainingRoot(normalized, "rootDir") ??
      (canonicalInclude
        ? this.findContainingRoot(path.normalize(canonicalInclude), "rootRealDir")
        : null);
    if (!lexicalMatch) {
      throw new ConfigIncludeError(
        `Include path escapes config directory: ${includePath} (root: ${this.rootDir})`,
        includePath,
      );
    }
    this.resolver.onLexicalPath?.(normalized);

    // SECURITY: Resolve symlinks and re-validate to prevent symlink bypass.
    // The realpath may legitimately land in a different allowed root than the
    // lexical path (e.g. config dir contains a symlink into an allowed root),
    // so we recheck across all roots rather than pinning to the lexical match.
    try {
      const real = fs.realpathSync(normalized);
      const realMatch = this.findContainingRoot(real, "rootRealDir");
      if (!realMatch) {
        throw new ConfigIncludeError(
          `Include path resolves outside config directory (symlink): ${includePath} (root: ${this.rootDir})`,
          includePath,
        );
      }
      return { resolvedPath: normalized, root: realMatch };
    } catch (err) {
      if (err instanceof ConfigIncludeError) {
        throw err;
      }
      if (isMissingPathError(err)) {
        // File doesn't exist yet - lexical containment check above is sufficient.
        return { resolvedPath: normalized, root: lexicalMatch };
      }
      throw new ConfigIncludeReadError(
        `Failed to resolve include file realpath: ${includePath} (resolved: ${normalized})`,
        includePath,
        err instanceof Error ? err : undefined,
      );
    }
  }

  private findContainingRoot(
    candidate: string,
    field: "rootDir" | "rootRealDir",
  ): IncludeRoot | null {
    if (isPathInside(this.boundary.configRoot[field], candidate)) {
      return this.boundary.configRoot;
    }
    for (const root of this.boundary.allowedRoots) {
      if (isPathInside(root[field], candidate)) {
        return root;
      }
    }
    return null;
  }

  private readFile(includePath: string, resolvedPath: string, root: IncludeRoot): string {
    try {
      if (this.resolver.readFileWithGuards) {
        // This guard revalidates the opened file against root.rootRealDir, so
        // symlink swaps between resolvePath() and read are rejected at open time.
        return this.resolver.readFileWithGuards({
          includePath,
          resolvedPath,
          rootRealDir: root.rootRealDir,
        });
      }
      return this.resolver.readFile(resolvedPath);
    } catch (err) {
      if (err instanceof ConfigIncludeError) {
        throw err;
      }
      throw new ConfigIncludeReadError(
        `Failed to read include file: ${includePath} (resolved: ${resolvedPath})`,
        includePath,
        err instanceof Error ? err : undefined,
      );
    }
  }

  private parseFile(includePath: string, resolvedPath: string, raw: string): unknown {
    try {
      return this.resolver.parseJson(raw);
    } catch (err) {
      throw new ConfigIncludeError(
        `Failed to parse include file: ${includePath} (resolved: ${resolvedPath})`,
        includePath,
        err instanceof Error ? err : undefined,
        resolvedPath,
      );
    }
  }
}

function safeRealpath(target: string): string {
  return canonicalizeContainmentRootSync(target);
}

/** Capture the lexical and canonical include roots once for a resolver traversal. */
function createConfigIncludeBoundary(
  configPath: string,
  allowedRoots: ReadonlyArray<string> = [],
): IncludeBoundary {
  const configRootDir = path.normalize(path.dirname(configPath));
  return {
    configRoot: {
      rootDir: configRootDir,
      rootRealDir: path.normalize(safeRealpath(configRootDir)),
    },
    allowedRoots: allowedRoots
      .filter((entry) => typeof entry === "string" && entry.length > 0 && path.isAbsolute(entry))
      .map((entry) => {
        const rootDir = path.normalize(entry);
        return { rootDir, rootRealDir: path.normalize(safeRealpath(rootDir)) };
      }),
  };
}

export function readConfigIncludeFileWithGuards(params: IncludeFileReadParams): string {
  const ioFs = params.ioFs ?? fs;
  const maxBytes = params.maxBytes ?? MAX_INCLUDE_FILE_BYTES;
  if (!canUseRootFileOpen(ioFs)) {
    const raw = ioFs.readFileSync(params.resolvedPath, "utf-8");
    try {
      params.onResolvedPath?.(path.normalize(ioFs.realpathSync(params.resolvedPath)));
    } catch {
      // The guarded read succeeded; target tracking is best-effort on reduced fs shims.
    }
    return raw;
  }

  const opened = openRootFileSync({
    absolutePath: params.resolvedPath,
    rootPath: params.rootRealDir,
    rootRealPath: params.rootRealDir,
    boundaryLabel: "config directory",
    skipLexicalRootCheck: true,
    // Operator-authored config may symlink include files; fs-safe 0.5.2
    // rejects symlinks by default, but the include resolution session owns
    // the root policy and the pinned open keeps type/hardlink/byte checks.
    rejectSymlinks: false,
    maxBytes,
    ioFs,
  });
  if (!opened.ok) {
    if (opened.reason === "validation") {
      throw new ConfigIncludeError(
        `Include file failed security checks (regular file, max ${maxBytes} bytes, no hardlinks): ${params.includePath}`,
        params.includePath,
      );
    }
    throw new ConfigIncludeReadError(
      `Failed to read include file: ${params.includePath} (resolved: ${params.resolvedPath})`,
      params.includePath,
      opened.error instanceof Error ? opened.error : undefined,
    );
  }

  try {
    const raw = ioFs.readFileSync(opened.fd, "utf-8");
    params.onResolvedPath?.(path.normalize(opened.path));
    return raw;
  } finally {
    ioFs.closeSync(opened.fd);
  }
}

const defaultResolver: IncludeResolver = {
  readFile: (p) => fs.readFileSync(p, "utf-8"),
  readFileWithGuards: readConfigIncludeFileWithGuards,
  parseJson: parseJsonWithJson5Fallback,
};

/**
 * Creates a resolver that shares one immutable root snapshot across independent
 * include resolutions. Used when callers must isolate malformed sibling graphs.
 */
export function createConfigIncludeResolutionSession(
  configPath: string,
  allowedRoots: ReadonlyArray<string> = [],
): (obj: unknown, basePath: string, resolver?: IncludeResolver) => unknown {
  const boundary = createConfigIncludeBoundary(configPath, allowedRoots);
  return (obj, basePath, resolver = defaultResolver) =>
    new IncludeProcessor(basePath, resolver, boundary).process(obj);
}

/**
 * Resolves all $include directives in a parsed config object.
 */
export function resolveConfigIncludes(
  obj: unknown,
  configPath: string,
  resolver: IncludeResolver = defaultResolver,
  options: ResolveConfigIncludesOptions = {},
): unknown {
  const boundary = createConfigIncludeBoundary(configPath, options.allowedRoots ?? []);
  return new IncludeProcessor(configPath, resolver, boundary).process(obj);
}

/**
 * Resolves one top-level config field through the canonical include graph while
 * leaving unrelated top-level branches untouched. Early bootstrap readers use
 * this when a malformed sibling must not hide an independently valid setting.
 */
export function resolveConfigIncludesForTopLevelKey(
  obj: unknown,
  configPath: string,
  key: string,
  resolver: IncludeResolver = defaultResolver,
  options: ResolveConfigIncludesOptions = {},
): unknown {
  const boundary = createConfigIncludeBoundary(configPath, options.allowedRoots ?? []);
  return new IncludeProcessor(configPath, resolver, boundary, new Set([key])).process(obj);
}
