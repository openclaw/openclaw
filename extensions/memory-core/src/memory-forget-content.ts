import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { parseUsageCountedSessionIdFromFileName } from "openclaw/plugin-sdk/session-key-runtime";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  assertSeparateSessionImports,
  hasSelectedSessionImport,
  removeSessionImports,
  type SessionImportSources,
} from "./session-import-item.js";

export function referencesSession(
  value: string,
  agentId: string,
  sessionIds: ReadonlySet<string>,
): boolean {
  const agent = escapeRegExp(agentId);
  const references = new RegExp(
    `(?:^|[\\s[/:])(?:sessions/${agent}/|${agent}:(?!sessions/))([^\\s\\]#;:/]+)`,
    "gu",
  );
  return (
    [...value.matchAll(references)].some(([, reference]) =>
      sessionIds.has(parseUsageCountedSessionIdFromFileName(reference!) ?? reference!),
    ) ||
    [...value.matchAll(/\bSession ID:\s*([^;\s]+)/giu)].some(([, sessionId]) =>
      sessionIds.has(sessionId!),
    )
  );
}

export const PROMOTION_MARKER = /^\s*<!--\s*openclaw-memory-promotion:([^\n]*?)\s*-->\s*$/u;
const LINEAGE_MARKER = /^\s*<!--\s*openclaw-memory-lineage:[^\n]*?-->\s*$/u;

export type Quotations = ReadonlyMap<number, ReadonlySet<string>>;
function containsQuotation(line: string, quotations?: Quotations) {
  if (!quotations?.size) {
    return false;
  }
  for (const { index } of line.matchAll(/(?:User|Assistant): /gu)) {
    for (const [length, hashes] of quotations) {
      if (
        index + length <= line.length &&
        hashes.has(sha256Hex(line.slice(index, index + length)))
      ) {
        return true;
      }
    }
  }
  return false;
}

export function scrubMemoryContent(params: {
  content: string;
  source?: string;
  entryKeys: ReadonlySet<string>;
  sessionIds: ReadonlySet<string>;
  corpusSnippets: ReadonlySet<string>;
  quotations?: Quotations;
  importSources?: SessionImportSources;
  agentId: string;
}): { content: string; removedEntries: number; removedLines: number } {
  const sourceLines = params.content.split("\n");
  if (params.source) {
    assertSeparateSessionImports(sourceLines, params.agentId, params.sessionIds, params.source);
  }
  const { lines, retained } = removeSessionImports(
    params.content,
    sourceLines,
    (item) => item.agentId === params.agentId && params.sessionIds.has(item.sessionId),
    params.importSources,
  );
  const originalLength = lines.length;
  const corpusSnippets = [...params.corpusSnippets];
  let removedEntries = 0;
  let removedLines = sourceLines.length - lines.length;
  for (let index = 0; index < lines.length; index += 1) {
    const markerKey = PROMOTION_MARKER.exec(lines[index] ?? "")?.[1]?.trim();
    if (markerKey && params.entryKeys.has(markerKey)) {
      const start = index > 0 && LINEAGE_MARKER.test(lines[index - 1] ?? "") ? index - 1 : index;
      let end = index + 1;
      if (end < lines.length && !PROMOTION_MARKER.test(lines[end] ?? "")) {
        end += 1;
        while (end < lines.length && /^\s+\S/u.test(lines[end] ?? "")) {
          end += 1;
        }
      }
      lines.splice(start, end - start);
      removedEntries += 1;
      index = start - 1;
      continue;
    }
    const imported = retained.get(index + originalLength - lines.length);
    if (imported) {
      index += imported.lineCount - 1;
      continue;
    }
    // A copied marker rejected by the Markdown parser is not a legacy quotation.
    if (hasSelectedSessionImport(lines[index]!, params.agentId, params.sessionIds)) {
      continue;
    }
    if (
      containsQuotation(lines[index]!, params.quotations) ||
      corpusSnippets.some((snippet) => lines[index]?.includes(snippet))
    ) {
      lines.splice(index, 1);
      removedLines += 1;
      index -= 1;
      continue;
    }
    if (!referencesSession(lines[index] ?? "", params.agentId, params.sessionIds)) {
      continue;
    }
    const heading = /^(#{1,6})\s/u.exec(lines[index] ?? "");
    const rowIndent = /^(\s*)[-*+]\s/u.exec(lines[index] ?? "")?.[1]?.length;
    if (!heading && !/\bSession ID:/iu.test(lines[index] ?? "")) {
      continue;
    }
    let end = index + 1;
    while (end < lines.length) {
      const nextHeading = /^(#{1,6})\s/u.exec(lines[end] ?? "");
      if (
        (rowIndent !== undefined && (lines[end] ?? "").search(/\S/u) <= rowIndent) ||
        (nextHeading && (!heading || nextHeading[1]!.length <= heading[1]!.length)) ||
        /\bSession ID:/iu.test(lines[end] ?? "")
      ) {
        break;
      }
      end += 1;
    }
    lines.splice(index, end - index);
    removedEntries += 1;
    index -= 1;
  }
  return { content: lines.join("\n"), removedEntries, removedLines };
}
