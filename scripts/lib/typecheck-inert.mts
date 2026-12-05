import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import * as ts from "typescript/ast";
import { isCodeFile } from "../check-file-utils.ts";
import { createNativeTypeScriptParser } from "./native-typescript.mts";
import { walkTypeScriptTokens } from "./ts-guard-utils.mts";

type SourceChange = { path: string; before: string; after: string };
const TYPESCRIPT_PATH = /\.(?:ts|tsx|mts|cts)$/u;
// Some coverage directives count physical lines beyond their nearest token.
const COVERAGE_DIRECTIVE = /\b(?:istanbul|[cv]8|node:coverage)\s+(?:ignore|disable|enable)\b/iu;
const TOOL_COMMENT =
  /@|#(?!\d)|^\/\*!|(?:^\/[/*]+|\n\s*\*)\s*(?:\w+[-:]|webpack\w*\b|eslint\b|globals?\b|exported\b|jshint\b|jslint\b|noinspection\b|falls?\s*through\b|<)/iu;

/** Returns a syntax signature, or undefined when trivia could carry compiler semantics. */
function syntaxSignature(sourceFile: ts.SourceFile, commentsOnly: boolean) {
  const source = sourceFile.getFullText();
  // Each token keeps its preceding gap: "" adjacent, " " same-line trivia, "\n" line terminator.
  const tokens: Array<[string, string]> = [];
  // Tagged JSDoc can reference symbols (`{@link Foo}`, `@see Foo`), and its surrounding trivia
  // decides leading/trailing attachment, so that whole trivia run must stay byte-identical.
  const docs: Array<[number, string]> = [];
  let gap = "";
  let trivia = "";
  let tagged = false;
  let end = 0;
  let valid = true;
  let uncommented = "";
  let copyFrom = 0;
  walkTypeScriptTokens(sourceFile, (kind, pos, tokenEnd) => {
    // The scanner may skip unsupported trivia (for example a hashbang).
    if (pos !== end || tokenEnd < pos) {
      valid = false;
    }
    end = tokenEnd;
    const text = source.slice(pos, end);
    if (
      kind === ts.SyntaxKind.SingleLineCommentTrivia ||
      kind === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      // TypeScript matches pragma names case-insensitively.
      if (
        /@ts-|@jsx/iu.test(text) ||
        text.startsWith("///") ||
        (commentsOnly && COVERAGE_DIRECTIVE.test(text))
      ) {
        valid = false;
      } else if (text.startsWith("/**") && text.includes("@")) {
        tagged = true;
      } else if (commentsOnly) {
        // Keep annotations and tool pragmas byte-for-byte, including their attachment.
        // Numeric issue references are prose. Package mentions are conservatively retained.
        if (TOOL_COMMENT.test(text)) {
          tagged = true;
        } else {
          // Remove a comment's own line, but preserve all formatting outside it.
          let start = pos;
          while (start > copyFrom && (source[start - 1] === " " || source[start - 1] === "\t")) {
            start--;
          }
          const newline = /^[ \t]*(?:\r\n|[\r\n\u2028\u2029])/u.exec(source.slice(tokenEnd));
          const ownLine =
            newline !== null && (start === 0 || /[\r\n\u2028\u2029]/u.test(source[start - 1]!));
          uncommented += source.slice(copyFrom, ownLine ? start : pos);
          copyFrom = tokenEnd + (ownLine ? newline[0].length : 0);
        }
      }
    } else if (kind !== ts.SyntaxKind.WhitespaceTrivia && kind !== ts.SyntaxKind.NewLineTrivia) {
      if (kind <= ts.SyntaxKind.NonTextFileMarkerTrivia) {
        valid = false;
      }
      if (tagged) {
        docs.push([tokens.length, trivia]);
      }
      tokens.push([commentsOnly && tokens.length === 0 ? "" : gap, text]);
      gap = "";
      trivia = "";
      tagged = false;
      return;
    }
    trivia += text;
    // Adjacency matters too: the parser rescans `>` together with an adjacent `=` or `>`.
    gap = gap === "\n" || /[\r\n\u2028\u2029]/u.test(text) ? "\n" : " ";
  });
  if (tagged) {
    docs.push([tokens.length, trivia]);
  }
  return valid && end === source.length
    ? JSON.stringify([tokens, docs, commentsOnly ? uncommented + source.slice(copyFrom) : null])
    : undefined;
}

/** Compare syntax in one native snapshot, preserving literal bytes, adjacency, and ASI boundaries. */
export function findTypecheckInertSources(
  changes: readonly SourceChange[],
  commentsOnly = false,
): string[] {
  const candidates = changes.filter(
    (change) => TYPESCRIPT_PATH.test(change.path) || (commentsOnly && isCodeFile(change.path)),
  );
  try {
    using parser = createNativeTypeScriptParser();
    const sources = candidates.flatMap((change, index) =>
      [change.before, change.after].map((text, version) => ({
        fileName: `.typecheck-inert/${index}/${version}/${path.basename(change.path)}`,
        text,
      })),
    );
    const parsed = parser.parseSourceFiles(sources);
    return candidates.flatMap((change, index) => {
      const offset = index * 2;
      if (
        parser.getSyntacticDiagnostics(sources[offset]!.fileName).length ||
        parser.getSyntacticDiagnostics(sources[offset + 1]!.fileName).length
      ) {
        return [];
      }
      const before = syntaxSignature(parsed[offset]!, commentsOnly);
      return before !== undefined && before === syntaxSignature(parsed[offset + 1]!, commentsOnly)
        ? [change.path]
        : [];
    });
  } catch (error) {
    // Keep validation, but make an unavailable classifier visible (for example under Bun).
    console.error(
      `comment-only classification unavailable; validation retained: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

/** Only existing regular files with a regular merge-base blob can be omitted. */
export function findTypecheckInertPaths({
  paths,
  base,
  cwd = process.cwd(),
}: {
  paths: readonly string[];
  base: string;
  cwd?: string;
}): string[] {
  try {
    const mergeBase = execFileSync("git", ["merge-base", base, "HEAD"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return findInertPathsAtBase(paths, mergeBase, cwd, false);
  } catch {
    return [];
  }
}

/** Compare tracked validation inputs against the caller's exact base, including in shallow CI. */
export function classifyValidationPaths(
  base: string,
  watched: readonly string[],
  prosePath: string,
  cwd = process.cwd(),
) {
  const changed = execFileSync(
    "git",
    ["diff", "--no-renames", "--name-only", "-z", base, "--", ...watched],
    { cwd, stdio: ["ignore", "pipe", "pipe"] },
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  const comments = changed.includes(prosePath)
    ? findInertPathsAtBase([prosePath], base, cwd, true)
    : [];
  return { comments, remaining: changed.filter((file) => !comments.includes(file)) };
}

function findInertPathsAtBase(
  paths: readonly string[],
  base: string,
  cwd: string,
  commentsOnly: boolean,
): string[] {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
  // Lossy decoding would map different invalid bytes to the same replacement text.
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    const changes: SourceChange[] = [];
    for (const file of paths.filter((candidate) => TYPESCRIPT_PATH.test(candidate))) {
      try {
        const stat = lstatSync(path.resolve(cwd, file));
        if (!stat.isFile()) {
          continue;
        }
        const entry = git(["ls-tree", "-z", base, "--", `:(literal)${file}`]).toString();
        if (!/^100(?:644|755) blob [0-9a-f]+\t/u.test(entry)) {
          continue;
        }
        if (commentsOnly && !entry.startsWith(stat.mode & 0o100 ? "100755 " : "100644 ")) {
          continue;
        }
        changes.push({
          path: file,
          before: utf8.decode(git(["show", `${base}:${file}`])),
          after: utf8.decode(readFileSync(path.resolve(cwd, file))),
        });
      } catch {
        // Missing/deleted paths and unreadable blobs retain their normal lanes.
      }
    }
    return findTypecheckInertSources(changes, commentsOnly);
  } catch {
    return [];
  }
}
