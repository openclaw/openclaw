import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import * as ts from "typescript/ast";
import { collectConsumedSafetyCommentLines } from "./check-assertion-safety-ratchet.mts";
import { createMockSourceView } from "./check-test-mock-exports.mts";
import { productionFile } from "./database-dialect-inventory.mts";
import { getChangedPathFacts, isTestFileTarget } from "./lib/changed-path-facts.mjs";
import { scanClosedMockFactories } from "./lib/mock-factory-scan.mts";
import {
  createNativeTypeScriptParser,
  type NativeTypeScriptParser,
} from "./lib/native-typescript.mts";
import {
  loadRatchetSources,
  parseRatchetArgs,
  reportRatchetFailures,
  resolveRatchetBase,
} from "./lib/shrink-ratchet.mts";
import { isSourceCommentPath, sourceCommentRoots } from "./lib/source-comment-paths.mts";
import { collectTypeScriptCommentRanges } from "./lib/ts-guard-utils.mts";

const attribution =
  /^(?:(?:adapted|derived|copied|ported|taken) from|based on|originally (?:by|from)|source:)\s+\S/iu;

function yearlessCopyright(text: string) {
  const match = /^(?:portions )?(?:copyright:?(?: \(c\)| ©)?|©|\(c\)) (.+)$/iu.exec(text);
  if (!match) {
    return false;
  }
  const holder = match[1]!
    .replace(/ all rights reserved\.?$/iu, "")
    .replace(/ <(?:[^\s<>@]+@[^\s<>@]+|https?:\/\/[^\s<>]+)>\.?$/iu, "")
    .replace(/ (?:and )?(?:other )?(?:contributors|affiliates|authors)\.?$/iu, "");
  return /^(?:the )?\p{Lu}[\p{L}\d.,'-]*(?: (?:&|and|the|of|\p{Lu}[\p{L}\d.,'-]*))*$/u.test(holder);
}

function legalMarker(text: string) {
  return (
    /^(?:SPDX-(?:License-Identifier|FileCopyrightText):|Licensed under\s+\S|@(?:license|preserve)\b)/iu.test(
      text,
    ) ||
    /^(?:portions\s+)?(?:copyright\b:?(?:\s*(?:\(c\)|©))?|\(c\)|©)\s*\d{4}\b/iu.test(text) ||
    yearlessCopyright(text) ||
    /^(?:The )?(?:MIT License(?: \(MIT\))?|Apache License(?:,? (?:Version )?2\.0)?|Mozilla Public License(?:,? (?:v\.?|Version) ?2\.0)?)[.]?$/iu.test(
      text,
    ) ||
    /^(?:This Source Code Form is subject to the terms\b|Licensed to the Apache Software Foundation\b|Permission is hereby granted\b)/iu.test(
      text,
    )
  );
}

function normalizeNotice(text: string) {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, " ")
    .trim();
}

const noticeText = ` ${normalizeNotice(`
  All rights reserved.
  Permission is hereby granted, free of charge, to any person obtaining a copy
  of this software and associated documentation files (the "Software"), to deal
  in the Software without restriction, including without limitation the rights
  to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
  copies of the Software, and to permit persons to whom the Software is
  furnished to do so, subject to the following conditions:
  The above copyright notice and this permission notice shall be included in all
  copies or substantial portions of the Software.
  The Software is provided "as is", without warranty of any kind, express or
  implied, including but not limited to the warranties of merchantability,
  fitness for a particular purpose and noninfringement. In no event shall the
  authors or copyright holders be liable for any claim, damages or other
  liability, whether in an action of contract, tort or otherwise, arising from,
  out of or in connection with the Software or the use or other dealings in the Software.
  Licensed to the Apache Software Foundation (ASF) under one or more
  contributor license agreements. See the NOTICE file distributed with
  this work for additional information regarding copyright ownership.
  The ASF licenses this file to You under the Apache License, Version 2.0
  (the "License"); you may not use this file except in compliance with the License.
  You may obtain a copy of the License at https://www.apache.org/licenses/LICENSE-2.0
  Unless required by applicable law or agreed to in writing, software
  distributed under the License is distributed on an "AS IS" BASIS,
  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  See the License for the specific language governing permissions and limitations under the License.
  This Source Code Form is subject to the terms of the Mozilla Public
  License, v. 2.0. If a copy of the MPL was not distributed with this
  file, You can obtain one at https://mozilla.org/MPL/2.0/.
`)} `;

function legalContinuation(previous: string, text: string) {
  const words = normalizeNotice(text.replace(/http:\/\//iu, "https://"));
  if (!words) {
    return false;
  }
  const fragment = words.split(" ").length < 3 ? `${normalizeNotice(previous)} ${words}` : words;
  return (
    noticeText.includes(` ${fragment} `) ||
    /^You may obtain a copy at https?:\/\/www\.apache\.org\/licenses\/LICENSE-2\.0\.?$/iu.test(text)
  );
}

function requiredDirective(file: string, raw: string, text: string) {
  if (/^(?:kysely|sqlite)-allow-raw(?::|[ \t]+--)[ \t]+\S/u.test(text)) {
    return (
      /^src\/.*\.tsx?$/u.test(file) &&
      (text.startsWith("kysely-") ||
        !/\.(?:(?:test|spec|e2e)\.ts$|test-(?:helpers|support)\.)/u.test(file))
    );
  }
  if (/^\/\* pg-sqlite-only: [ \t]*\S.* \*\/$/u.test(raw)) {
    return productionFile(file);
  }
  if (/^openclaw-temp-dir:[ \t]*allow[ \t]+\S/u.test(text)) {
    return file !== "test/helpers/temp-dir.ts" && getChangedPathFacts(file).isChangedLaneTest;
  }
  return (
    /^pragma: allowlist (?:nextline )?secret$/u.test(text) ||
    /^@vitest-environment(?:-options)?\s+\S/u.test(text) ||
    /^(?:(?:oxlint|eslint|stylelint)-(?:disable(?:-next-line|-line)?\s+[A-Za-z0-9_@][\w@/-]*(?:\s*,\s*[A-Za-z0-9_@][\w@/-]*)*|enable\b)|(?:prettier|oxfmt|biome)-ignore(?:-start|-end)?|@ts-(?:expect-error|check)\b|(?:istanbul|c8|v8) ignore\b)/u.test(
      text,
    ) ||
    /^(?:\/\s*<(?:reference|amd-module|amd-dependency)\b|[#@]__\w+__|[#@]\s*source(?:Mapping)?URL=|webpack\w+:|@vite-ignore\b)/u.test(
      text,
    )
  );
}

function publicDocEnds(parsed: ts.SourceFile) {
  const ends = new Set<number>();
  function record(node: ts.Node) {
    const doc = node.jsDoc?.at(-1);
    if (
      doc &&
      !parsed.text.slice(doc.end, node.getStart(parsed)).trim() &&
      !/@(?:internal|private)\b/u.test(doc.getText(parsed))
    ) {
      ends.add(doc.end);
    }
  }
  function visitSignature(node: ts.Node) {
    if (
      ts.isMethodDeclaration(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node)
    ) {
      if (
        (!ts.isConstructorDeclaration(node) && ts.isPrivateIdentifier(node.name)) ||
        node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword)
      ) {
        return;
      }
      record(node);
    } else if (
      ts.isPropertySignatureDeclaration(node) ||
      ts.isMethodSignatureDeclaration(node) ||
      ts.isCallSignatureDeclaration(node) ||
      ts.isConstructSignatureDeclaration(node) ||
      ts.isIndexSignatureDeclaration(node)
    ) {
      record(node);
    } else if (!ts.isTypeNode(node) && !ts.isParameterDeclaration(node)) {
      return;
    }
    node.forEachChild(visitSignature);
  }
  for (const statement of parsed.statements) {
    if (
      (ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isFunctionDeclaration(statement)) &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      record(statement);
      statement.forEachChild(visitSignature);
    }
  }
  return ends;
}

function mockIsolationLines(root: string, staged: boolean, ref?: string) {
  let view: ReturnType<typeof createMockSourceView> | undefined;
  return (file: string, parsed: ts.SourceFile) => {
    if (!parsed.text.includes("// mock-isolation: ") || /\.d\.[cm]?ts$/u.test(file)) {
      return undefined;
    }
    const lines = new Set<number>();
    scanClosedMockFactories(
      parsed,
      (specifier) => (view ??= createMockSourceView(root, staged, ref)).resolve(file, specifier),
      (line) => lines.add(line),
    );
    return lines;
  };
}

function comments(
  parser: NativeTypeScriptParser,
  file: string,
  source: string,
  isolation: ReturnType<typeof mockIsolationLines>,
) {
  if (!source.includes("//") && !source.includes("/*")) {
    return [];
  }
  const parsed = parser.parseSourceFile(file, source);
  const diagnostic = parser.getSyntacticDiagnostics(file)[0];
  if (diagnostic) {
    throw new Error(`${file}: ${diagnostic.text}`);
  }
  const entries = [];
  const isolated = isolation(file, parsed);
  const safetyLines = source.includes("SAFETY:")
    ? collectConsumedSafetyCommentLines(file, source, parsed)
    : undefined;
  const testFile = isTestFileTarget(file);
  const docEnds =
    source.includes("/**") && !getChangedPathFacts(file).isChangedLaneTest
      ? publicDocEnds(parsed)
      : undefined;
  let nextStandaloneLine = -1;
  let noticeLine: string | undefined;
  let attributionStart: number | undefined;
  for (const { pos, end } of collectTypeScriptCommentRanges(parsed)) {
    const raw = source.slice(pos, end);
    const tagLines =
      testFile && raw.includes("@module-tag") ? raw.split(/\r\n|[\r\n\u2028\u2029]/u) : undefined;
    const lines = raw
      .slice(raw.startsWith("/*!") ? 3 : 2, raw.startsWith("/*") ? -2 : undefined)
      .split(/\r\n|[\r\n\u2028\u2029]/u)
      .map((line) => line.replace(/^\s*\*+/u, "").trim());
    const first = lines.findIndex(Boolean);
    const { line, character } = parsed.getLineAndCharacterOfPosition(pos);
    const standalone = raw.startsWith("//") && !source.slice(pos - character, pos).trim();
    if (!standalone || line !== nextStandaloneLine) {
      noticeLine = undefined;
      attributionStart = undefined;
    }
    nextStandaloneLine = standalone ? line + 1 : -1;
    let typeDepth = 0;
    let deprecated = false;
    let summary = docEnds?.has(end);
    for (const [offset, text] of lines.entries()) {
      if (
        (offset === first && requiredDirective(file, raw, text)) ||
        (standalone && isolated?.has(line + 1)) ||
        (raw.startsWith("//") && safetyLines?.has(line + 1)) ||
        (tagLines &&
          /^(?:\/\/|\/?\*+)\s*@module-tag\s+[\w/-]+\b(?:\s*\*\/)?$/u.test(tagLines[offset]!.trim()))
      ) {
        nextStandaloneLine = -1;
        summary = false;
        continue;
      }
      if (text.startsWith("@")) {
        summary = false;
      }
      if (!text || text.startsWith("@")) {
        deprecated = /^@deprecated\s+\S/u.test(text);
      }
      if (!text || deprecated) {
        continue;
      }
      if (legalMarker(text) || (noticeLine && legalContinuation(noticeLine, text))) {
        if (attributionStart !== undefined) {
          entries.length = attributionStart;
          attributionStart = undefined;
        }
        noticeLine = text;
        continue;
      }
      noticeLine = undefined;
      if (attribution.test(text)) {
        attributionStart ??= entries.length;
      } else {
        attributionStart = undefined;
      }
      if (
        typeDepth > 0 ||
        /^@(?:type|typedef|prop(?:erty)?|param|arg(?:ument)?|returns?|template|satisfies|import|implements|extends|augments|callback|enum|this|throws)\s*\{/u.test(
          text,
        )
      ) {
        for (const brace of text.matchAll(/[{}]/gu)) {
          typeDepth += brace[0] === "{" ? 1 : -1;
          if (typeDepth === 0) {
            break;
          }
        }
        continue;
      }
      if (
        /^@(?:typedef|template|import|callback|implements|extends|augments|deprecated|overload|internal|public|private|protected|readonly|override|jsx\w*)\b/u.test(
          text,
        )
      ) {
        continue;
      }
      entries.push({
        text,
        line: line + offset + 1,
        summary: Boolean(summary),
        jsDoc: raw.startsWith("/**"),
      });
    }
  }
  return entries;
}

export function collectNewSourceComments(
  root: string,
  options: { base?: string; staged: boolean; mergeBase?: boolean },
) {
  const base = resolveRatchetBase(root, options);
  if (!base) {
    throw new Error("A Git base is required to check source comments.");
  }
  const git = (args: string[]) =>
    execFileSync("git", [...args, "--", ...sourceCommentRoots], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    })
      .split("\0")
      .filter(Boolean);
  const fields = git([
    "diff",
    "--raw",
    "--no-abbrev",
    "--find-renames",
    "--diff-filter=ADMRT",
    "-z",
    ...(options.staged ? ["--cached"] : []),
    base,
  ]);
  const changed = new Map<string, string | undefined>();
  const deleted = new Map<string, string[]>();
  for (let i = 0; i < fields.length;) {
    const metadata = fields[i++]!.split(" ");
    const status = metadata[4]!;
    const from = fields[i++]!;
    if (status === "D") {
      if (!options.staged && isSourceCommentPath(from)) {
        const blob = metadata[2]!;
        const paths = deleted.get(blob) ?? [];
        paths.push(from);
        deleted.set(blob, paths);
      }
      continue;
    }
    const file = status.startsWith("R") ? fields[i++]! : from;
    if (isSourceCommentPath(file)) {
      changed.set(file, status === "A" || !isSourceCommentPath(from) ? undefined : from);
    }
  }
  if (!options.staged) {
    for (const file of git(["ls-files", "-z", "--others", "--exclude-standard"]).filter(
      isSourceCommentPath,
    )) {
      let from: string | undefined;
      if (deleted.size && lstatSync(path.join(root, file)).isFile()) {
        const blob = execFileSync("git", ["hash-object", "--no-filters", "--", file], {
          cwd: root,
          encoding: "utf8",
        }).trim();
        from = deleted.get(blob)?.pop();
      }
      changed.set(file, from);
    }
  }
  using parser = createNativeTypeScriptParser({ cwd: root });
  const baseIsolation = mockIsolationLines(root, false, base);
  const currentIsolation = mockIsolationLines(root, options.staged);
  const failures: string[] = [];
  const files = [...changed.keys()].toSorted();
  for (let offset = 0; offset < files.length; offset += 32) {
    const batch = files.slice(offset, offset + 32);
    const before = loadRatchetSources(
      root,
      batch.flatMap((file) => changed.get(file) ?? []),
      base,
    );
    const fromIndex: string[] = [];
    const worktree = new Map<string, string>();
    for (const file of batch) {
      const fullPath = path.join(root, file);
      const stat = options.staged ? undefined : lstatSync(fullPath, { throwIfNoEntry: false });
      if (!stat) {
        fromIndex.push(file);
      } else if (stat.isFile()) {
        worktree.set(file, readFileSync(fullPath, "utf8"));
      }
    }
    const indexed = loadRatchetSources(root, fromIndex);
    for (const file of batch) {
      const source = worktree.get(file) ?? indexed.get(file);
      if (source === undefined) {
        continue;
      }
      const current = comments(parser, file, source, currentIsolation);
      if (!current.length) {
        continue;
      }
      const old = changed.get(file);
      const remaining = new Map<string, { ordinary: number; summaries: number }>();
      for (const { text, summary } of old
        ? comments(parser, old, before.get(old)!, baseIsolation)
        : []) {
        const count = remaining.get(text) ?? { ordinary: 0, summaries: 0 };
        count[summary ? "summaries" : "ordinary"]++;
        remaining.set(text, count);
      }
      for (const { text, summary } of current) {
        const count = remaining.get(text);
        if (summary && count && count.summaries > 0) {
          count.summaries--;
        }
      }
      for (const { text, line, summary, jsDoc } of current) {
        if (summary) {
          continue;
        }
        const count = remaining.get(text);
        if (jsDoc && count && count.summaries > 0) {
          count.summaries--;
        } else if (count && count.ordinary > 0) {
          count.ordinary--;
        } else {
          failures.push(`${file}:${line}`);
        }
      }
    }
  }
  return failures;
}

export function main(root: string, argv: string[]) {
  const args = parseRatchetArgs(argv);
  if (args.prune) {
    throw new Error("Source comments use the Git base, not a writable baseline.");
  }
  return Number(
    reportRatchetFailures(
      [
        {
          title: "New source commentary (see AGENTS.md, Design):",
          entries: collectNewSourceComments(root, args),
        },
      ],
      "Replace narration with clear code or tests. Fix type errors instead of suppressing them. Preserve required annotations.",
    ),
  );
}

if (import.meta.main) {
  process.exitCode = main(process.cwd(), process.argv.slice(2));
}
