import fs from "node:fs/promises";
import path from "node:path";
import { overwriteFileHandleWithAuthority } from "@openclaw/fs-safe/advanced";
import type { SessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { isErrno } from "../infra/errno.js";
import { FsSafeError, root as fsRoot } from "../infra/fs-safe.js";
import { lstatIfExists, statIfExists } from "../infra/path-existence.js";
import { expandOsHomePrefix } from "./sessions/tools/path-utils.js";

export type HostFileMutationPreparer = SessionSourceAssertion["prepareSessionSourceStorageEffect"];

export async function prepareHostFileMutation(
  prepare: HostFileMutationPreparer,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const prepared = await prepare?.();
  return {
    assertCurrent: () => {
      signal?.throwIfAborted();
      prepared?.assertCurrent();
    },
    [Symbol.asyncDispose]: async () => {
      await prepared?.release?.();
    },
  };
}

export async function createHostFileExclusive(
  filePath: string,
  content: string,
  assertBeforeMutation: () => void,
) {
  const parent = await fsRoot(path.dirname(filePath));
  const name = path.basename(filePath);
  try {
    await parent.create(process.platform === "win32" ? name : `./${name}`, content, {
      atomic: true,
      durable: false,
      mkdir: false,
      mode: 0o666 & ~process.umask(),
      assertBeforeMutation,
    });
  } catch (error) {
    if (error instanceof FsSafeError && error.code === "invalid-path" && isErrno(error.cause)) {
      throw error.cause;
    }
    throw error;
  }
}

export async function writeHostFile(
  absolutePath: string,
  content: string,
  abortSignal?: AbortSignal,
  prepareMutation?: HostFileMutationPreparer,
) {
  const resolved = path.resolve(expandOsHomePrefix(absolutePath));
  {
    await using effect = await prepareHostFileMutation(prepareMutation, abortSignal);
    effect.assertCurrent();
    await fs.mkdir(path.dirname(resolved), { recursive: true });
  }
  const existing = await statIfExists(resolved);
  if (!existing?.isFile()) {
    await using effect = await prepareHostFileMutation(prepareMutation, abortSignal);
    if (!existing && !(await lstatIfExists(resolved, "ENOENT"))?.isSymbolicLink()) {
      await createHostFileExclusive(resolved, content, effect.assertCurrent);
    } else {
      effect.assertCurrent();
      await fs.writeFile(resolved, content, "utf-8");
    }
    return;
  }
  const handle = await fs.open(resolved, "r+");
  try {
    await using effects = new AsyncDisposableStack();
    await overwriteFileHandleWithAuthority(handle, Buffer.from(content, "utf-8"), async () => {
      const effect = effects.use(await prepareHostFileMutation(prepareMutation, abortSignal));
      return effect.assertCurrent;
    });
  } finally {
    await handle.close().catch(() => undefined);
  }
}
