/**
 * `openclaw path` — shell access to the OcPath substrate verbs.
 *
 * Subcommands: `resolve` / `set` / `find` / `validate` / `emit`.
 * TTY-aware output: human when interactive, JSON when piped; `--json`
 * / `--human` override.
 */

import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import type { Command } from "commander";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import { terminalText } from "openclaw/plugin-sdk/terminal-safe-text";
import { inferKind } from "./oc-path/dispatch.js";
import { OcPathEditError } from "./oc-path/edit-error.js";
import { findOcPaths } from "./oc-path/find.js";
import { MAX_JSONC_INPUT_BYTES, parseJsonc } from "./oc-path/jsonc/parse.js";
import { parseJsonl } from "./oc-path/jsonl/parse.js";
import { OcPathError, formatOcPath, parseOcPath, type OcPath } from "./oc-path/oc-path.js";
import { parseMd } from "./oc-path/parse.js";
import { OcEmitSentinelError, REDACTED_SENTINEL } from "./oc-path/sentinel.js";
import { resolveOcPath, setOcPath, type OcAst, type OcMatch } from "./oc-path/universal.js";
import { parseYaml } from "./oc-path/yaml/parse.js";

interface PathCommandOptions {
  readonly json?: boolean;
  readonly human?: boolean;
  readonly valueJson?: boolean;
  readonly cwd?: string;
  readonly file?: string;
  readonly dryRun?: boolean;
  readonly diff?: boolean;
}

type OutputMode = "human" | "json";

// Keep every parser behind the shipped JSONC ceiling so user-selected files
// cannot allocate an unbounded input before format-specific validation runs.
const MAX_OC_PATH_INPUT_BYTES = MAX_JSONC_INPUT_BYTES;

const SCRUB_PLACEHOLDER = "[REDACTED]";

// Defense-in-depth: replace the redaction sentinel with `[REDACTED]`
// before writing, even if upstream emits it.
function scrubSentinel(s: string): string {
  return s.replaceAll(REDACTED_SENTINEL, SCRUB_PLACEHOLDER);
}

function detectMode(options: PathCommandOptions): OutputMode {
  if (options.json === true) {
    return "json";
  }
  if (options.human === true) {
    return "human";
  }
  return process.stdout.isTTY ? "human" : "json";
}

function emit(mode: OutputMode, value: unknown, humanFallback: () => string): void {
  if (mode === "json") {
    process.stdout.write(scrubSentinel(JSON.stringify(value, null, 2)));
    return;
  }
  process.stdout.write(scrubSentinel(humanFallback()));
}

function emitError(mode: OutputMode, message: string, code = "ERR"): void {
  const scrubbed = scrubSentinel(message);
  if (mode === "json") {
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: { type: "cli_error", code, message: scrubbed } })}\n`,
    );
    return;
  }
  process.stderr.write(terminalText`${code}: ${scrubbed}\n`);
}

function tryParse(pathStr: string, mode: OutputMode): OcPath | null {
  try {
    return parseOcPath(pathStr);
  } catch (err) {
    if (err instanceof OcPathError) {
      emitError(mode, `parse failed: ${err.message}`, err.code);
      process.exitCode = 2;
      return null;
    }
    throw err;
  }
}

async function loadOcPathFile(
  absPath: string,
  addressKind: OcAst["kind"] | null,
  mode: OutputMode,
  params: { requireUtf8?: boolean } = {},
): Promise<OcAst | null> {
  const kind = addressKind ?? inferKind(absPath);
  let raw: string;
  try {
    // A blocking open can hang on a FIFO before stat can reject it. O_NONBLOCK
    // preserves regular-file and symlink reads while making that check reachable.
    const handle = await fs.open(absPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        emitError(mode, `not a regular file: ${absPath}`, "OC_PATH_FILE_NOT_REGULAR");
        process.exitCode = 2;
        return null;
      }
      // `end` is inclusive, so a raced growth can return at most the cap plus one byte.
      const bytes =
        stat.size > MAX_OC_PATH_INPUT_BYTES
          ? null
          : Buffer.concat(
              await handle
                .createReadStream({ autoClose: false, end: MAX_OC_PATH_INPUT_BYTES, start: 0 })
                .toArray(),
            );
      if (bytes === null || bytes.length > MAX_OC_PATH_INPUT_BYTES) {
        emitError(
          mode,
          `input exceeds ${MAX_OC_PATH_INPUT_BYTES} bytes${stat.size > MAX_OC_PATH_INPUT_BYTES ? `; got ${stat.size}` : ""}`,
          kind === "jsonc" ? "OC_JSONC_INPUT_TOO_LARGE" : "OC_PATH_INPUT_TOO_LARGE",
        );
        process.exitCode = 2;
        return null;
      }
      // Both set and emit return file contents. Replacement decoding would
      // silently change bytes before either command can report the result.
      if (params.requireUtf8 === true && !isUtf8(bytes)) {
        emitError(
          mode,
          `input is not valid UTF-8; the file was left unchanged: ${absPath}. ` +
            `Convert or repair a backed-up copy as UTF-8, then retry.`,
          "OC_PATH_INPUT_NOT_UTF8",
        );
        process.exitCode = 2;
        return null;
      }
      raw = bytes.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch (err) {
    // fs failures (ENOENT/EACCES/EISDIR/EMFILE/...) escape the domain paths above;
    // keep them in the documented error envelope so the cause stays visible.
    const message = err instanceof Error ? err.message : String(err);
    emitError(
      mode,
      `failed to read ${absPath}: ${message}. Check that the file exists and that you can read it, then retry.`,
      "OC_PATH_FILE_UNREADABLE",
    );
    process.exitCode = 2;
    return null;
  }
  if (kind === "jsonc") {
    const result = parseJsonc(raw);
    if (result.oversizedInputBytes !== undefined) {
      emitError(
        mode,
        `input exceeds MAX_JSONC_INPUT_BYTES (${MAX_JSONC_INPUT_BYTES} bytes; got ${result.oversizedInputBytes})`,
        "OC_JSONC_INPUT_TOO_LARGE",
      );
      process.exitCode = 2;
      return null;
    }
    return result;
  }
  if (kind === "jsonl") {
    return parseJsonl(raw);
  }
  if (kind === "yaml") {
    return parseYaml(raw);
  }
  return parseMd(raw);
}

function resolveFsPath(path: OcPath, options: PathCommandOptions): string {
  if (options.file !== undefined) {
    return resolvePath(options.file);
  }
  return resolvePath(options.cwd ?? process.cwd(), path.file);
}

class OcPathWriteRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly advice: string,
  ) {
    super(reason);
    this.name = "OcPathWriteRefusal";
  }
}

async function writeOcPathFile(fsPath: string, contents: string): Promise<void> {
  const targetPath = await fs.realpath(fsPath).catch(() => fsPath);
  const directory = dirname(targetPath);
  const tempPath = join(directory, `.oc-path-${process.pid}-${randomUUID()}.tmp`);
  const stats = await fs.stat(targetPath);
  if (stats.nlink > 1) {
    throw new OcPathWriteRefusal(
      `the target has ${stats.nlink} hard links and replacing one name would silently detach the others`,
      "Break the extra links, or apply the same edit to each name after breaking them, then retry.",
    );
  }
  const mode = stats.mode & 0o777;
  await fs.access(targetPath, fsConstants.W_OK);
  try {
    await fs.access(directory, fsConstants.W_OK | fsConstants.X_OK);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new OcPathWriteRefusal(
      `the containing directory ${directory} must allow creating and replacing a file entry: ${detail}`,
      "Check that you can write in that directory, then retry.",
    );
  }
  const handle = await fs.open(
    tempPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(contents, "utf-8");
    await handle.sync();
    await handle.chmod(mode);
    await handle.close();
    await fs.rename(tempPath, targetPath);
  } catch (err) {
    await handle.close().catch(() => {});
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

// Inspection summaries are terminal text; emit and dry-run preserve source bytes.
function formatMatchHuman(match: OcMatch): string {
  if (match.kind === "leaf") {
    return terminalText`leaf @ L${match.line}: ${JSON.stringify(match.valueText)} (${match.leafType})`;
  }
  if (match.kind === "node") {
    return terminalText`node @ L${match.line} [${match.descriptor}]`;
  }
  if (match.kind === "insertion-point") {
    return terminalText`insertion-point @ L${match.line} [${match.container}]`;
  }
  return terminalText`root @ L${match.line}`;
}

function formatUnifiedDiff(oldBytes: string, newBytes: string, fsPath: string): string {
  if (oldBytes === newBytes) {
    return "";
  }
  const oldLines = oldBytes.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const newLines = newBytes.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let start = 0;
  while (start < oldLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const contextStart = Math.max(0, start - 3);
  const trailing = Math.min(3, oldLines.length - oldEnd);

  // Empty-side patches preserve newline markers without a quadratic search
  // when a Markdown edit normalizes every CRLF line in a large file.
  const formatLines = (prefix: string, lines: string[]) =>
    (structuredPatch("", "", "", lines.join("")).hunks[0]?.lines ?? []).map((line) =>
      line.startsWith("+") ? `${prefix}${line.slice(1)}` : line,
    );
  const patch = structuredPatch(fsPath, fsPath, "", "");
  patch.hunks.push({
    oldStart: contextStart + 1,
    oldLines: oldEnd - contextStart + trailing,
    newStart: contextStart + 1,
    newLines: newEnd - contextStart + trailing,
    lines: [
      ...formatLines(" ", oldLines.slice(contextStart, start)),
      ...formatLines("-", oldLines.slice(start, oldEnd)),
      ...formatLines("+", newLines.slice(start, newEnd)),
      ...formatLines(" ", oldLines.slice(oldEnd, oldEnd + trailing)),
    ],
  });
  return formatPatch(patch, FILE_HEADERS_ONLY);
}

function withCommonOpts(cmd: Command): Command {
  return cmd
    .option("--json", "Force JSON output")
    .option("--human", "Force human output")
    .option("--cwd <dir>", "Resolve file slot against this directory")
    .option("--file <file>", "Override the file slot's resolved path");
}

export function registerPathCli(program: Command): void {
  const path = program
    .command("path")
    .description("Inspect and edit workspace files via the oc:// addressing scheme")
    .addHelpText("after", "\nDocs: https://docs.openclaw.ai/cli/path\n");

  withCommonOpts(
    path
      .command("resolve")
      .description("Print the match at an oc:// path")
      .argument("<oc-path>", "oc:// path to resolve"),
  ).action(async (pathStr: string, options: PathCommandOptions) => {
    const mode = detectMode(options);
    const ocPath = tryParse(pathStr, mode);
    if (ocPath === null) {
      return;
    }
    const ast = await loadOcPathFile(resolveFsPath(ocPath, options), inferKind(ocPath.file), mode);
    if (ast === null) {
      return;
    }
    let match: OcMatch | null;
    try {
      match = resolveOcPath(ast, ocPath);
    } catch (err) {
      if (err instanceof OcPathError) {
        // resolveOcPath throws on wildcard patterns — point at find.
        emitError(mode, `resolve refused: ${err.message}`, err.code);
        process.exitCode = 2;
        return;
      }
      throw err;
    }
    if (match === null) {
      emit(mode, { resolved: false, ocPath: pathStr }, () => terminalText`not found: ${pathStr}`);
      process.exitCode = 1;
      return;
    }
    emit(mode, { resolved: true, ocPath: pathStr, match }, () => formatMatchHuman(match));
  });

  withCommonOpts(
    path
      .command("find")
      .description("Enumerate matches for a wildcard / predicate oc:// pattern")
      .argument("<pattern>", "oc:// pattern"),
  ).action(async (patternStr: string, options: PathCommandOptions) => {
    const mode = detectMode(options);
    const pattern = tryParse(patternStr, mode);
    if (pattern === null) {
      return;
    }
    // The parser already split query delimiters; a remaining ? is a literal filename character.
    // File-slot * wildcards would silently ENOENT during readFile; reject.
    if (pattern.file.includes("*")) {
      emitError(
        mode,
        `find: file-slot wildcards are not supported (got "${pattern.file}"). ` +
          `Pass a concrete file path; multi-file globbing is a follow-up feature.`,
        "OC_PATH_FILE_WILDCARD_UNSUPPORTED",
      );
      process.exitCode = 2;
      return;
    }
    const ast = await loadOcPathFile(
      resolveFsPath(pattern, options),
      inferKind(pattern.file),
      mode,
    );
    if (ast === null) {
      return;
    }
    const matches = findOcPaths(ast, pattern);
    emit(
      mode,
      {
        pattern: patternStr,
        count: matches.length,
        matches: matches.map((m) => ({ path: formatOcPath(m.path), match: m.match })),
      },
      () => {
        if (matches.length === 0) {
          return terminalText`0 matches for ${patternStr}`;
        }
        const plural = matches.length === 1 ? "" : "es";
        const lines = [terminalText`${matches.length} match${plural} for ${patternStr}:`];
        for (const m of matches) {
          const displayPath = terminalText`${formatOcPath(m.path)}`;
          lines.push(`  ${displayPath}  →  ${formatMatchHuman(m.match)}`);
        }
        return lines.join("\n");
      },
    );
    if (matches.length === 0) {
      process.exitCode = 1;
    }
  });

  withCommonOpts(
    path
      .command("set")
      .description("Write a leaf value at an oc:// path")
      .argument("<oc-path>", "oc:// path to write")
      .argument("<value>", "string value to write")
      .option("--value-json", "Parse <value> as JSON for JSON/JSONC/JSONL leaf replacement")
      .option("--dry-run", "Print bytes without writing")
      .option("--diff", "With --dry-run, print a unified diff instead of full bytes"),
  ).action(async (pathStr: string, value: string, options: PathCommandOptions) => {
    const mode = detectMode(options);
    if (options.diff === true && options.dryRun !== true) {
      emit(
        mode,
        { ok: false, reason: "--diff requires --dry-run" },
        () => "set failed: --diff requires --dry-run",
      );
      process.exitCode = 1;
      return;
    }
    const ocPath = tryParse(pathStr, mode);
    if (ocPath === null) {
      return;
    }
    const fsPath = resolveFsPath(ocPath, options);
    const ast = await loadOcPathFile(fsPath, inferKind(ocPath.file), mode, { requireUtf8: true });
    if (ast === null) {
      return;
    }

    let updated: OcAst;
    try {
      updated = setOcPath(ast, ocPath, value, { valueJson: options.valueJson === true });
    } catch (err) {
      if (err instanceof OcPathEditError) {
        const detail = err.detail;
        emit(
          mode,
          { ok: false, reason: err.reason, detail },
          () =>
            terminalText`set failed: ${err.reason}${detail !== undefined ? ` — ${detail}` : ""}`,
        );
        process.exitCode = 1;
        return;
      }
      // Keep sentinel errors inside the scrubbed --json error boundary.
      if (err instanceof OcEmitSentinelError) {
        emitError(mode, `set refused: ${err.message}`, "OC_EMIT_SENTINEL");
        process.exitCode = 1;
        return;
      }
      throw err;
    }
    // Setters guard edits and publish the rebuilt bytes; round-trip emission reads them verbatim.
    const newBytes = updated.raw;
    const byteLength = Buffer.byteLength(newBytes, "utf8");

    if (options.dryRun === true) {
      const diff = options.diff === true ? formatUnifiedDiff(ast.raw, newBytes, fsPath) : undefined;
      emit(
        mode,
        { ok: true, dryRun: true, bytes: newBytes, ...(diff !== undefined ? { diff } : {}) },
        () =>
          diff !== undefined
            ? diff || terminalText`--dry-run: no byte changes for ${fsPath}`
            : `${terminalText`--dry-run: would write ${byteLength} bytes to ${fsPath}`}\n${newBytes}`,
      );
      return;
    }
    try {
      await writeOcPathFile(fsPath, newBytes);
    } catch (err) {
      // Write failures (ENOSPC/EACCES/...) stay in the documented envelope too.
      const message = err instanceof Error ? err.message : String(err);
      const advice =
        err instanceof OcPathWriteRefusal
          ? err.advice
          : "Check that you can write the file and that the volume has free space, then retry.";
      emitError(
        mode,
        `failed to write ${fsPath}: ${message}. The file was left unchanged. ${advice}`,
        "OC_PATH_WRITE_FAILED",
      );
      process.exitCode = 2;
      return;
    }
    emit(
      mode,
      { ok: true, dryRun: false, bytesWritten: byteLength, fsPath },
      () => terminalText`wrote ${byteLength} bytes to ${fsPath}`,
    );
  });

  path
    .command("validate")
    .description("Parse an oc:// path and print its slot structure")
    .argument("<oc-path>", "oc:// path to validate")
    .option("--json", "Force JSON output")
    .option("--human", "Force human output")
    .action((pathStr: string, options: PathCommandOptions) => {
      const mode = detectMode(options);
      try {
        const ocPath = parseOcPath(pathStr);
        emit(
          mode,
          {
            valid: true,
            ocPath: pathStr,
            formatted: formatOcPath(ocPath),
            structure: ocPath,
          },
          () => {
            const lines = [
              terminalText`valid: ${pathStr}`,
              terminalText`  file:    ${ocPath.file}`,
            ];
            if (ocPath.section !== undefined) {
              lines.push(terminalText`  section: ${ocPath.section}`);
            }
            if (ocPath.item !== undefined) {
              lines.push(terminalText`  item:    ${ocPath.item}`);
            }
            if (ocPath.field !== undefined) {
              lines.push(terminalText`  field:   ${ocPath.field}`);
            }
            if (ocPath.session !== undefined) {
              lines.push(terminalText`  session: ${ocPath.session}`);
            }
            return lines.join("\n");
          },
        );
      } catch (err) {
        if (err instanceof OcPathError) {
          emit(
            mode,
            { valid: false, code: err.code, message: err.message },
            () => terminalText`INVALID: ${err.code}: ${err.message}`,
          );
          process.exitCode = 1;
          return;
        }
        throw err;
      }
    });

  withCommonOpts(
    path
      .command("emit")
      .description("Round-trip a file through parse + emit")
      .argument("<file>", "Path to a workspace file"),
  ).action(async (fileArg: string, options: PathCommandOptions) => {
    const mode = detectMode(options);
    const fsPath =
      options.file !== undefined
        ? resolvePath(options.file)
        : resolvePath(options.cwd ?? process.cwd(), fileArg);
    const ast = await loadOcPathFile(fsPath, inferKind(fsPath) ?? inferKind(fileArg), mode, {
      requireUtf8: true,
    });
    if (ast === null) {
      return;
    }
    const bytes = ast.raw;
    if (mode === "json") {
      process.stdout.write(scrubSentinel(JSON.stringify({ ok: true, kind: ast.kind, bytes })));
      return;
    }
    process.stdout.write(bytes);
  });

  // Bare `openclaw path` prints help and exits 0 (matches the core
  // applyParentDefaultHelpAction contract).
  path.action(() => {
    path.outputHelp();
    process.exitCode = 0;
  });
}
