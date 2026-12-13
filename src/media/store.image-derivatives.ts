import fs from "node:fs/promises";
import path from "node:path";
import { readFileHandleBounded } from "@openclaw/fs-safe/advanced";
import { fileStore } from "@openclaw/fs-safe/store";
import { MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import { runFsSafeStoreOperation } from "../infra/fs-safe-filesystem-worker.js";
import { getMediaDir } from "./store-path.js";
import { MEDIA_FILE_MODE } from "./store.shared.js";

/**
 * Image derivatives are the JPEGs our image sanitizer produced from inbound originals: one
 * directory per original, one file per sanitization variant. They are pruned by the media TTL
 * like the originals, `deleteMediaBuffer` removes them with their original, and a read requires
 * the original to still exist. Callers pass ids already validated by the inbound URI parser or
 * the media store.
 */
const DERIVATIVE_SUBDIR = "image-derivatives/inbound";

function openStore() {
  return fileStore({
    allowDrvfsRenameRecovery: true,
    rootDir: getMediaDir(),
    dirMode: 0o700,
    maxBytes: MAX_IMAGE_BYTES,
    mode: MEDIA_FILE_MODE,
  });
}

const derivativePath = (id: string, variant: string) =>
  path.posix.join(DERIVATIVE_SUBDIR, id, `${variant}.jpg`);

/** Reads an inbound original's derivative for `variant`, or undefined when either is gone. */
export async function readInboundImageDerivative(
  id: string,
  variant: string,
): Promise<Buffer | undefined> {
  const store = openStore();
  await using original = await store.open(path.posix.join("inbound", id)).catch(() => null);
  if (!original?.stat.isFile()) {
    return undefined;
  }
  await using derivative = await store.open(derivativePath(id, variant)).catch(() => null);
  return derivative?.stat.isFile()
    ? await readFileHandleBounded(derivative.handle, MAX_IMAGE_BYTES)
    : undefined;
}

/**
 * Stores the JPEG our image sanitizer produced from an inbound original for `variant`. The copy
 * takes the original's mtime rounded down to the second (exact in seconds, never later), so the
 * media TTL prune never keeps it after its original.
 */
export async function writeInboundImageDerivative(
  id: string,
  variant: string,
  buffer: Buffer,
): Promise<void> {
  const original = await fs.stat(path.join(getMediaDir(), "inbound", id));
  const written = await openStore().write(derivativePath(id, variant), buffer, {
    maxBytes: MAX_IMAGE_BYTES,
    tempPrefix: "image-derivative",
    durable: false,
  });
  const seconds = Math.floor(original.mtimeMs / 1000);
  await fs.utimes(written, seconds, seconds);
}

/** Removes every derivative of an inbound original; the original's deletion owns the call. */
export async function deleteInboundImageDerivatives(id: string): Promise<void> {
  const dir = path.posix.join(DERIVATIVE_SUBDIR, id);
  const names = await fs.readdir(path.join(getMediaDir(), dir)).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
    return [];
  });
  for (const name of names) {
    await runFsSafeStoreOperation({
      type: "remove-store-file",
      rootDir: getMediaDir(),
      relativePath: path.posix.join(dir, name),
    });
  }
}
