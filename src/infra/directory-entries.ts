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
  options: {
    includeFileKind?: boolean;
    rejectLossyNames?: boolean;
    requestedDirectory?: string;
  } = {},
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
    if (
      options.rejectLossyNames === true &&
      Buffer.from(record.name, "utf8").toString("utf8") !== record.name
    ) {
      throw new Error(
        `Cannot copy sandbox directory ${options.requestedDirectory ?? "(requested source)"}: entry name cannot be represented losslessly as UTF-8. Choose another source or ask the operator to rename the entry.`,
      );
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
