import { stat as fsStat } from "node:fs/promises";
import { AsyncContext } from "../../../shared/async-context.js";

type FileWriteObserver = {
  readBefore: () => Promise<string | undefined>;
  record: (before: string | undefined, content: string) => void;
};

export const fileWriteObserver = new AsyncContext<
  (filePath: string) => FileWriteObserver | undefined
>(Symbol("fileWriteObserver"));

export type PersistedFileStat = {
  type: "file" | "directory" | "other";
  size: number;
  mtimeMs?: number;
};

export async function readPersistedFileStat(
  absolutePath: string,
  isMissing: (error: unknown) => boolean,
): Promise<PersistedFileStat | null> {
  try {
    const stat = await fsStat(absolutePath);
    return {
      type: stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other",
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  } catch (error) {
    if (isMissing(error)) {
      return null;
    }
    throw error;
  }
}

type PersistedUtf8FileOperations = {
  readFile: (absolutePath: string, signal?: AbortSignal) => Promise<Buffer | string>;
  statFile: (absolutePath: string, signal?: AbortSignal) => Promise<PersistedFileStat | null>;
};

export async function verifyPersistedUtf8File(
  absolutePath: string,
  content: string,
  operations: PersistedUtf8FileOperations,
  signal?: AbortSignal,
): Promise<boolean> {
  const expectedContent = Buffer.from(content, "utf8");
  const stat = await operations.statFile(absolutePath, signal).catch(() => null);
  if (!stat || stat.type !== "file" || stat.size !== expectedContent.byteLength) {
    return false;
  }
  const readback = await operations.readFile(absolutePath, signal).catch(() => undefined);
  if (readback === undefined) {
    return false;
  }
  const persistedContent = Buffer.isBuffer(readback) ? readback : Buffer.from(readback, "utf8");
  return persistedContent.equals(expectedContent);
}
