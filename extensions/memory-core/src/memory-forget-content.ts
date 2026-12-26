import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { parseUsageCountedSessionIdFromFileName } from "openclaw/plugin-sdk/session-key-runtime";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  assertSeparateSessionImports,
  hasSelectedSessionImport,
  removeSessionImports,
  type SessionImportSources,
} from "./session-import-item.js";

const SESSION_ID_REFERENCE = /\bSession ID:\s*([^;\s]+)/giu;
const SESSION_PATH_REFERENCE =
  /(?:\/|(?<![\w/])(?:\.\.?\/)*(?:([\w.-]+)\/)?)sessions\/([^\s\]#)]+)/gu;
const WEB_URL = /https?:\/\/(?:\[[\da-f:.]+\])?(?:[^\s<>`[\]]|\[\])+/giu;

export function citesUnselectedSession(
  line: string,
  agentId: string,
  sessionIds: ReadonlySet<string>,
  matchedSource?: string,
) {
  for (const [, sessionId] of line.matchAll(SESSION_ID_REFERENCE)) {
    if (!sessionIds.has(sessionId!)) {
      return true;
    }
  }
  if (!line.includes("sessions/")) {
    return false;
  }
  for (const [path, owner, source] of line.replace(WEB_URL, " ").matchAll(SESSION_PATH_REFERENCE)) {
    if (
      source!.includes("/")
        ? path.startsWith("/")
        : !parseUsageCountedSessionIdFromFileName(source!.replace(/\W+$/u, ""))
    ) {
      continue;
    }
    if (
      (owner !== undefined && owner !== agentId) ||
      (source !== matchedSource &&
        (!source!.startsWith(`${agentId}/`) || !sessionIds.has(source!.slice(agentId.length + 1))))
    ) {
      return true;
    }
  }
  return false;
}

export function referencesSession(
  value: string,
  agentId: string,
  sessionIds: ReadonlySet<string>,
): boolean {
  const agent = escapeRegExp(agentId);
  const references = new RegExp(
    `(?:^|[\\s[(:]|\\./)(?:(?:${agent}/)?sessions/${agent}/|${agent}:(?!sessions/))([^\\s\\]#);:/]+)`,
    "gu",
  );
  return (
    [...value.replace(WEB_URL, " ").matchAll(references)].some(([, reference]) =>
      sessionIds.has(parseUsageCountedSessionIdFromFileName(reference!) ?? reference!),
    ) ||
    [...value.matchAll(SESSION_ID_REFERENCE)].some(([, sessionId]) => sessionIds.has(sessionId!))
  );
}

export const PROMOTION_MARKER = /^\s*<!--\s*openclaw-memory-promotion:([^\n]*?)\s*-->\s*$/u;
const LINEAGE_MARKER = /^\s*<!--\s*openclaw-memory-lineage:[^\n]*?-->\s*$/u;
const MARKDOWN_THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})\r?$/u;
const TOP_LEVEL_LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|\r?$)/u;

function endsPlainSessionBlock(line: string) {
  return (
    !/\S/u.test(line) ||
    MARKDOWN_THEMATIC_BREAK.test(line) ||
    TOP_LEVEL_LIST_ITEM.test(line) ||
    LINEAGE_MARKER.test(line) ||
    PROMOTION_MARKER.test(line)
  );
}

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
  const preserve = (line: string, matchedSource?: string) =>
    citesUnselectedSession(line, params.agentId, params.sessionIds, matchedSource);
  if (params.source) {
    assertSeparateSessionImports(sourceLines, params.agentId, params.sessionIds, params.source);
  }
  const { lines, retained } = removeSessionImports(
    params.content,
    sourceLines,
    (item) => item.agentId === params.agentId && params.sessionIds.has(item.sessionId),
    params.importSources,
    preserve,
  );
  const originalLength = lines.length;
  const protectedLine = (index: number) =>
    retained.has(index + originalLength - lines.length) ||
    preserve(lines[index]!) ||
    hasSelectedSessionImport(lines[index]!, params.agentId, params.sessionIds);
  const corpusSnippets = [...params.corpusSnippets];
  let removedEntries = 0;
  let removedLines = sourceLines.length - lines.length;
  for (let index = 0; index < lines.length; index += 1) {
    if (protectedLine(index)) {
      continue;
    }
    const markerKey = PROMOTION_MARKER.exec(lines[index] ?? "")?.[1]?.trim();
    if (markerKey && params.entryKeys.has(markerKey)) {
      const start = index > 0 && LINEAGE_MARKER.test(lines[index - 1] ?? "") ? index - 1 : index;
      let end = index + 1;
      if (end < lines.length && !PROMOTION_MARKER.test(lines[end]!) && !protectedLine(end)) {
        end += 1;
        while (end < lines.length && /^\s+\S/u.test(lines[end]!) && !protectedLine(end)) {
          end += 1;
        }
      }
      lines.splice(start, end - start);
      removedEntries += 1;
      index = start - 1;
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
    const isPlainSessionBlock = !heading && rowIndent === undefined;
    let end = index + 1;
    while (end < lines.length) {
      const nextLine = lines[end] ?? "";
      const nextHeading = /^(#{1,6})\s/u.exec(nextLine);
      if (
        protectedLine(end) ||
        (rowIndent !== undefined && nextLine.search(/\S/u) <= rowIndent) ||
        (isPlainSessionBlock && endsPlainSessionBlock(nextLine)) ||
        (nextHeading && (!heading || nextHeading[1]!.length <= heading[1]!.length)) ||
        /\bSession ID:/iu.test(nextLine)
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
