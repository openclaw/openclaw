import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import { overwriteFileHandleWithAuthority } from "@openclaw/fs-safe/advanced";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import type { SessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { isErrno } from "../infra/errno.js";
import {
  assertFsSafeFilesystemSuccess,
  runFsSafeFilesystemTask,
} from "../infra/fs-safe-filesystem-worker.js";
import { FsSafeError } from "../infra/fs-safe.js";
import { lstatIfExists, statIfExists } from "../infra/path-existence.js";
import { createWorkerMutationAuthority } from "../infra/worker-mutation-authority.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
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
  executableBits = 0,
) {
  const authority = createWorkerMutationAuthority(AsyncLocalStorage.bind(assertBeforeMutation));
  try {
    const command = {
      type: "create-host-file-exclusive" as const,
      filePath,
      content,
      mode: (0o666 & ~process.umask()) | executableBits,
      decision: authority.buffer,
      nativeMode: getFsSafeNativeConfig().mode,
    };
    const options = {
      onNotification: authority.onNotification,
      inputBytes: Buffer.byteLength(content),
    };
    for (;;) {
      try {
        assertFsSafeFilesystemSuccess(await runFsSafeFilesystemTask(command, options));
        return;
      } catch (error) {
        if (!(error instanceof WorkerTaskError) || !error.capacityAvailable) {
          throw error;
        }
        await error.capacityAvailable;
      }
    }
  } catch (error) {
    authority.throwIfRefused();
    if (error instanceof FsSafeError && error.code === "invalid-path" && isErrno(error.cause)) {
      throw error.cause;
    }
    throw error;
  } finally {
    authority.dispose();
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
