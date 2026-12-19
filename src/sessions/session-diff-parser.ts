import { expectDefined } from "@openclaw/normalization-core";
import type { SessionDiffFile } from "../../packages/gateway-protocol/src/index.js";
import { unquoteGitPath } from "../infra/git-path-quote.js";

type FileStatus = SessionDiffFile["status"];
type NameStatusEntry = { path: string; oldPath?: string; status: FileStatus };
type NumstatEntry = { additions: number; deletions: number; binary: boolean; oldPath?: string };

function pathCount(code: string) {
  return code[0] === "R" || code[0] === "C" ? 2 : 1;
}

function nameStatusEntry(code: string, source: string, path: string): NameStatusEntry {
  const letter = code[0];
  if (letter === "R" || letter === "C") {
    return { path, oldPath: source, status: letter === "R" ? "renamed" : "added" };
  }
  const status = letter === "A" ? "added" : letter === "D" ? "deleted" : "modified";
  return { path, status };
}

export function parseNameStatusZ(text: string): NameStatusEntry[] {
  const tokens = text.split("\0");
  const entries: NameStatusEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const code = tokens[index];
    if (!code) {
      continue;
    }
    const source = tokens[index + 1];
    index += pathCount(code);
    const path = tokens[index];
    if (source !== undefined && path) {
      entries.push(nameStatusEntry(code, source, path));
    }
  }
  return entries;
}

function parseNumstatTokens(tokens: readonly string[], start: number): Map<string, NumstatEntry> {
  const byPath = new Map<string, NumstatEntry>();
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    const [added, deleted, ...pathParts] = token.split("\t");
    const inlinePath = pathParts.join("\t");
    if (added === undefined || deleted === undefined) {
      continue;
    }
    const binary = added === "-";
    const entry: NumstatEntry = {
      additions: binary ? 0 : Number.parseInt(added, 10) || 0,
      deletions: binary ? 0 : Number.parseInt(deleted, 10) || 0,
      binary,
    };
    if (inlinePath) {
      byPath.set(inlinePath, entry);
      continue;
    }
    const oldPath = tokens[i + 1];
    const path = tokens[i + 2];
    i += 2;
    if (oldPath && path) {
      byPath.set(path, { ...entry, oldPath });
    }
  }
  return byPath;
}

export function parseDiffInventoryZ(text: string, prefixFiles?: number) {
  const tokens = text.split("\0", prefixFiles === undefined ? undefined : prefixFiles * 3 + 1);
  const entries: NameStatusEntry[] = [];
  const removedObjects = new Map<string, string>();
  let index = 0;
  while (index < tokens.length) {
    const header = tokens[index];
    if (!header?.startsWith(":")) {
      break;
    }
    const code = header.slice(header.lastIndexOf(" ") + 1);
    const count = pathCount(code);
    const source = tokens[index + 1];
    const path = tokens[index + count];
    if (!source || !path || index + count + 1 >= tokens.length) {
      index = tokens.length;
      break;
    }
    if (code === "D" || code[0] === "R") {
      const [, mode, object, target] =
        /^:([0-7]{6}) [0-7]{6} ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([0-9a-f]+) (?:D|R\d+)$/.exec(
          header,
        ) ?? [];
      if (
        mode &&
        mode !== "000000" &&
        object &&
        target?.length === object.length &&
        !/^0+$/.test(object)
      ) {
        removedObjects.set(source, `${mode}\0${object}`);
      }
    }
    entries.push(nameStatusEntry(code, source, path));
    index += count + 1;
  }
  return {
    entries,
    numstat: parseNumstatTokens(tokens, index),
    removedObjects,
  };
}

function decodeGitPath(value: string): string {
  if (!value.startsWith('"')) {
    return value;
  }
  const bytes = Buffer.from(value);
  const decoded = unquoteGitPath(bytes);
  return decoded?.end === bytes.length ? decoded.bytes.toString("utf8") : value;
}

function chunkPath(chunk: string): string | null {
  const newFile = /(?:^|\n)\+\+\+ (b\/[^\t\n]+|"b\/[^\n]+")\t?(?:\n|$)/.exec(chunk);
  if (newFile) {
    return decodeGitPath(expectDefined(newFile[1], "new file capture group 1")).slice(2);
  }
  const oldFile = /(?:^|\n)--- (a\/[^\t\n]+|"a\/[^\n]+")\t?(?:\n|$)/.exec(chunk);
  if (oldFile) {
    return decodeGitPath(expectDefined(oldFile[1], "old file capture group 1")).slice(2);
  }
  const renameTo = /(?:^|\n)rename to ([^\n]+)(?:\n|$)/.exec(chunk);
  if (renameTo) {
    return decodeGitPath(expectDefined(renameTo[1], "rename to capture group 1"));
  }
  const header =
    /(?:^|\n)diff --git (?:"a\/((?:\\.|[^"\\\n])*)" "b\/\1"|a\/([^\n]+) b\/\2)(?:\n|$)/.exec(chunk);
  if (!header) {
    return null;
  }
  return header[1] === undefined
    ? expectDefined(header[2], "header capture group 2")
    : decodeGitPath(`"${header[1]}"`);
}

export function splitPatchByFile(patch: string, clipped = false): Map<string, string> {
  const byPath = new Map<string, string>();
  if (!patch.trim()) {
    return byPath;
  }
  const parts = patch.split(/(?<=\n)(?=diff --git )/);
  for (const [index, part] of parts.entries()) {
    if ((clipped && index === 0) || !part.startsWith("diff --git ")) {
      continue;
    }
    const path = chunkPath(part);
    if (path) {
      byPath.set(path, part);
    }
  }
  return byPath;
}
