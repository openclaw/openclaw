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
  options: { includeFileKind?: boolean; rejectLossyNames?: boolean } = {},
): DirectoryEntry[] {
  const rawEntries: unknown = JSON.parse(text);
  if (!Array.isArray(rawEntries)) {
    throw new Error("Invalid sandbox directory listing.");
  }
  const entries: DirectoryEntry[] = [];
  for (const entry of rawEntries) {
    const record = asNullableRecord(entry);
    if (!record || typeof record.name !== "string" || typeof record.isDirectory !== "boolean") {
      throw new Error("Invalid sandbox directory entry.");
    }
    if (Buffer.from(record.name, "utf8").toString("utf8") !== record.name) {
      if (options.rejectLossyNames === true) {
        throw new Error(
          "Invalid sandbox directory entry name: entry name cannot be represented losslessly as UTF-8.",
        );
      }
      continue;
    }
    const parsed: DirectoryEntry = {
      name: record.name,
      isDirectory: record.isDirectory,
    };
    if (options.includeFileKind === true && typeof record.isFile === "boolean") {
      parsed.isFile = record.isFile;
    }
    entries.push(parsed);
  }
  return entries;
}
