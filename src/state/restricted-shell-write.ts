import { randomUUID } from "node:crypto";
import { lstatSync, statSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolvePathPrefix } from "@openclaw/fs-safe/advanced";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isNotFoundPathError } from "../infra/path-guards.js";
import { getProcessInstanceStartTime, isPidDefinitelyDead } from "../shared/pid-alive.js";

export const RESTRICTED_SHELL_WRITES = "exec.restrictedShellWrites";

type PendingWrite = {
  id: string;
  location: string;
  object: string;
  pending: { pid: number; start: number | null; digest?: string; depth?: number; finished?: true };
};

type ShellWrite = PendingWrite | { object: string; pending?: never };

export type ShellWriteChange = {
  remove?: string;
  add?: ShellWrite;
  unlinked?: string;
};

function isShellWrite(value: unknown): value is ShellWrite {
  const hash = (field: unknown) => typeof field === "string" && /^[a-f0-9]{64}$/.test(field);
  if (!isRecord(value) || !hash(value.object)) {
    return false;
  }
  const pending = value.pending;
  return (
    pending === undefined ||
    (typeof value.id === "string" &&
      hash(value.location) &&
      isRecord(pending) &&
      Number.isSafeInteger(pending.pid) &&
      (pending.start === null || Number.isSafeInteger(pending.start)) &&
      (pending.depth === undefined ||
        (typeof pending.depth === "number" &&
          Number.isSafeInteger(pending.depth) &&
          pending.depth > 0)) &&
      (pending.finished === undefined || pending.finished === true) &&
      (pending.digest === undefined || hash(pending.digest)))
  );
}

export function decodeShellWrites(value: unknown): ShellWrite[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || !value.every(isShellWrite)) {
    throw new Error("Invalid restricted shell write evidence");
  }
  return value;
}

export async function readRestrictedShellWrites() {
  const { executeExistingOpenClawStateRead } = await import("./openclaw-state-db-readonly.js");
  const result = await executeExistingOpenClawStateRead(
    {},
    { type: "machineState.read", input: { key: RESTRICTED_SHELL_WRITES } },
    { current: true },
  );
  return decodeShellWrites(result?.row ? JSON.parse(result.row.value_json) : undefined);
}

async function changeShellWrites(input: ShellWriteChange) {
  const { runOpenClawStateWorkerOperation } = await import("./openclaw-state-worker-store.js");
  const { captureOpenClawStateWorkerContext } = await import("./openclaw-state-worker-context.js");
  await runOpenClawStateWorkerOperation(captureOpenClawStateWorkerContext({}), (scope) =>
    scope.execute({ type: "machineState.restrictedShellWrite", input }),
  );
}

export function restrictedShellObjectKey(stat: BigIntStats) {
  return sha256Hex([stat.dev, stat.ino, stat.birthtimeNs].join(":"));
}

function entryKey(file: string, depth = 1) {
  let parent = path.dirname(file);
  for (let i = 1; i < depth; i++) {
    const next = path.dirname(parent);
    if (next === parent) {
      return undefined;
    }
    parent = next;
  }
  const stat = statSync(parent, { bigint: true, throwIfNoEntry: false });
  return (
    stat && sha256Hex(JSON.stringify([restrictedShellObjectKey(stat), path.relative(parent, file)]))
  );
}

export async function recordWritableShellBind(file: string, identity: string) {
  const stat = await fs.stat(file, { bigint: true });
  if (stat.isFile() && restrictedShellObjectKey(stat) === identity) {
    await changeShellWrites({ add: { object: identity } });
  }
}

function revisionKey(stat: BigIntStats) {
  return sha256Hex([restrictedShellObjectKey(stat), stat.ctimeNs].join(":"));
}

async function statIfPresent(file: string) {
  try {
    return await fs.stat(file, { bigint: true });
  } catch (error) {
    if (!isNotFoundPathError(error)) {
      throw error;
    }
    return undefined;
  }
}

export type ShellWriteGuard = {
  assertCurrent: () => void;
  onPublished?: (object: string) => void;
};

export function publishedShellObject(file: string) {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() && (stat.mode & 0o111n) !== 0n ? restrictedShellObjectKey(stat) : undefined;
}

async function settleWrite(write: PendingWrite, file: string, unlinked?: string) {
  const retain = () =>
    changeShellWrites({
      remove: write.id,
      unlinked,
      add: { ...write, pending: { ...write.pending, finished: true } },
    });
  if (entryKey(file, write.pending.depth) !== write.location) {
    return await retain();
  }
  const stat = await statIfPresent(file);
  const installed =
    stat?.isFile() &&
    (stat.mode & 0o111n) !== 0n &&
    revisionKey(stat) !== write.object &&
    (write.pending.digest === undefined ||
      sha256Hex(await fs.readFile(file)) === write.pending.digest);
  if (entryKey(file, write.pending.depth) !== write.location) {
    return await retain();
  }
  await changeShellWrites({
    remove: write.id,
    unlinked,
    add: installed && stat ? { object: restrictedShellObjectKey(stat) } : undefined,
  });
}

async function withPreviousFile<T>(
  file: string,
  run: (guard?: ShellWriteGuard) => Promise<T>,
  record?: PendingWrite,
  exclusive = false,
) {
  let published: string | undefined;
  let admitted = !exclusive;
  const previous = exclusive
    ? undefined
    : await fs
        .open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
        .catch(() => undefined);
  try {
    if (record) {
      await changeShellWrites({ add: record });
    }
    try {
      return await run(
        record
          ? {
              assertCurrent: () => {
                if (entryKey(file, record.pending.depth) !== record.location) {
                  throw new Error("Destination directory changed. Check the path and retry.");
                }
                if (exclusive && lstatSync(file, { throwIfNoEntry: false })) {
                  throw new FsSafeError("already-exists", "file already exists");
                }
                admitted = true;
              },
              onPublished: (object) => {
                published = object;
              },
            }
          : undefined,
      );
    } finally {
      const old = await previous?.stat({ bigint: true });
      const unlinked = old?.nlink === 0n ? restrictedShellObjectKey(old) : undefined;
      if (record && (published || !admitted)) {
        await changeShellWrites({
          remove: record.id,
          unlinked,
          add: published ? { object: published } : undefined,
        });
      } else if (record) {
        await settleWrite(record, file, unlinked);
      } else if (unlinked) {
        await changeShellWrites({ unlinked });
      }
    }
  } finally {
    await previous?.close();
  }
}

export async function withRestrictedShellRemoval<T>(file: string, remove: () => Promise<T>) {
  const stat =
    process.platform === "win32"
      ? undefined
      : await fs.lstat(file, { bigint: true }).catch(() => undefined);
  if (
    !stat?.isFile() ||
    !(await readRestrictedShellWrites()).some(
      (entry) => !entry.pending && entry.object === restrictedShellObjectKey(stat),
    )
  ) {
    return await remove();
  }
  return await withPreviousFile(file, remove);
}

export async function withRestrictedShellWrite<T>(
  file: string,
  contents: string | Buffer | undefined,
  write: (guard?: ShellWriteGuard) => Promise<T>,
  operation: "write" | "create" = "write",
): Promise<T> {
  if (process.platform === "win32") {
    return await write();
  }
  const before = operation === "create" ? undefined : await statIfPresent(file);
  if (
    (before && !before.isFile()) ||
    (operation === "write" && contents !== undefined && (!before || !(before.mode & 0o111n)))
  ) {
    return await write({
      assertCurrent: () => {
        if (publishedShellObject(file)) {
          throw new Error("Destination changed to an executable. Check the path and retry.");
        }
      },
    });
  }
  const selected = before ? await fs.realpath(file) : file;
  const depth = before
    ? 1
    : (await resolvePathPrefix(path.dirname(selected))).unresolvedSegments.length + 1;
  const location = entryKey(selected, depth);
  if (!location) {
    throw new Error("Cannot verify the destination directory. Check the path and retry.");
  }
  return await withPreviousFile(
    file,
    write,
    {
      id: randomUUID(),
      location,
      object: before ? revisionKey(before) : sha256Hex("missing"),
      pending: {
        pid: process.pid,
        start: getProcessInstanceStartTime(process.pid),
        ...(contents === undefined ? {} : { digest: sha256Hex(contents) }),
        ...(depth === 1 ? {} : { depth }),
      },
    },
    operation === "create",
  );
}

export async function reconcileRestrictedShellWrites(writes: ShellWrite[], file: string) {
  let changed = false;
  for (const write of writes) {
    if (!write.pending || write.location !== entryKey(file, write.pending.depth)) {
      continue;
    }
    const { pid, start } = write.pending;
    const active = getProcessInstanceStartTime(pid);
    if (
      write.pending.finished ||
      isPidDefinitelyDead(pid) ||
      (start !== null && active !== null && start !== active)
    ) {
      await settleWrite(write, file);
      changed = true;
    }
  }
  return changed ? await readRestrictedShellWrites() : writes;
}

export function matchRestrictedShellWrite(
  writes: readonly ShellWrite[],
  file: string,
  stat: BigIntStats,
) {
  const object = restrictedShellObjectKey(stat);
  return writes.some((write) =>
    write.pending
      ? write.location === entryKey(file, write.pending.depth)
      : write.object === object,
  );
}
