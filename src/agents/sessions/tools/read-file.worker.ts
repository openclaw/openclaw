import type { Stats } from "node:fs";
import { serialize } from "node:v8";
import { readFileWindowFully, readRegularFile } from "@openclaw/fs-safe/advanced";
import { FsSafeError, root } from "../../../infra/fs-safe.js";
import type { ReadFilePage, ReadFilePageParams } from "./read-file-page.js";

export type RootFileReadParams = {
  rootDir: string;
  path: string;
  hardlinks: "allow" | "reject";
  maxBytes?: number;
  window?: { position: number; length: number };
};
export type RootFileRead = {
  buffer: Buffer;
  realPath: string;
  stat: Pick<Stats, "dev" | "ino" | "mode" | "size" | "mtimeMs" | "ctimeMs">;
};
export type FileReadResult<T = ReadFilePage> = T | { error: Error; code?: string };

async function readRootFile(params: RootFileReadParams): Promise<RootFileRead> {
  const directory = await root(params.rootDir, {
    hardlinks: params.hardlinks,
    symlinks: "reject",
    nonBlockingRead: true,
  });
  const opened = await directory.open(params.path);
  await using handle = opened.handle;
  const { dev, ino, mode, size, mtimeMs, ctimeMs } = opened.stat;
  if (params.maxBytes !== undefined && size > params.maxBytes) {
    throw new FsSafeError("too-large", "file exceeds the read limit");
  }
  const { position, length } = params.window ?? { position: 0, length: size };
  const buffer = Buffer.alloc(Math.min(length, Math.max(0, size - position)));
  const bytesRead = await readFileWindowFully(handle, buffer, position);
  return {
    buffer: buffer.subarray(0, bytesRead),
    realPath: opened.realPath,
    stat: { dev, ino, mode, size, mtimeMs, ctimeMs },
  };
}

let result: FileReadResult<ReadFilePage | RootFileRead>;
try {
  const filePath = process.argv[2];
  if (!filePath) {
    throw new Error("File read requires a path");
  }
  if (process.argv[3] === "page") {
    const { captureReadFilePage } = await import("./read-file-page.js");
    const params: ReadFilePageParams = JSON.parse(process.argv[4]!);
    result = await captureReadFilePage(filePath, params);
  } else if (process.argv[3] === "root") {
    const params: RootFileReadParams = JSON.parse(process.argv[4]!);
    result = await readRootFile(params);
  } else {
    result = { buffer: (await readRegularFile({ filePath })).buffer };
  }
} catch (error) {
  result = {
    error: error instanceof Error ? error : new Error(String(error)),
    ...(error instanceof Error && "code" in error && typeof error.code === "string"
      ? { code: error.code }
      : {}),
  };
}
process.stdout.write(serialize(result));
