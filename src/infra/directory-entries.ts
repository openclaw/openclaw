import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";

export type DirectoryEntry = {
  name: string;
  isDirectory: boolean;
  isFile?: boolean;
  size?: number;
  mtimeMs?: number;
};

export function parseDirectoryEntries(
  text: string,
  options: { includeFileKind?: boolean } = {},
): DirectoryEntry[] {
  const entries: unknown = JSON.parse(text);
  if (!Array.isArray(entries)) {
    throw new Error("Invalid sandbox directory listing.");
  }
  return entries.map((entry: unknown) => {
    const record = asNullableRecord(entry);
    if (!record || typeof record.name !== "string" || typeof record.isDirectory !== "boolean") {
      throw new Error("Invalid sandbox directory entry.");
    }
    const parsed: DirectoryEntry = {
      name: record.name,
      isDirectory: record.isDirectory,
    };
    if (options.includeFileKind === true && typeof record.isFile === "boolean") {
      parsed.isFile = record.isFile;
    }
    return parsed;
  });
}
