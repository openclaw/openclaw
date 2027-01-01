import { randomUUID } from "node:crypto";
import { statSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isNotFoundPathError } from "../infra/path-guards.js";
import { getProcessInstanceStartTime, isPidDefinitelyDead } from "../shared/pid-alive.js";

export const RESTRICTED_SHELL_WRITES = "exec.restrictedShellWrites";

type ShellWrite = {
  id: string;
  location: string;
  object: string;
  aliased?: boolean;
  pending?: { pid: number; start: number | null; digest: string };
};

export type ShellWriteChange = {
  remove: string[];
  add?: ShellWrite;
  previous?: { object: string; linked: boolean };
};

function isShellWrite(value: unknown): value is ShellWrite {
  const hash = (field: unknown) => typeof field === "string" && /^[a-f0-9]{64}$/.test(field);
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    hash(value.location) &&
    hash(value.object) &&
    (value.aliased === undefined || typeof value.aliased === "boolean") &&
    (value.pending === undefined ||
      (isRecord(value.pending) &&
        Number.isSafeInteger(value.pending.pid) &&
        (value.pending.start === null || Number.isSafeInteger(value.pending.start)) &&
        hash(value.pending.digest)))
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

function entryKey(realPath: string) {
  const parent = statSync(path.dirname(realPath), { bigint: true });
  return sha256Hex(JSON.stringify([restrictedShellObjectKey(parent), path.basename(realPath)]));
}

function installedWrite(location: string, stat: BigIntStats) {
  return {
    id: randomUUID(),
    location,
    object: restrictedShellObjectKey(stat),
    aliased: stat.nlink > 1n,
  };
}

export async function recordWritableShellBind(file: string, identity: string) {
  const stat = await fs.stat(file, { bigint: true });
  if (stat.isFile() && restrictedShellObjectKey(stat) === identity) {
    await changeShellWrites({
      remove: [],
      add: installedWrite(entryKey(await fs.realpath(file)), stat),
    });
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

async function settleWrite(
  write: ShellWrite,
  file: string,
  previous?: ShellWriteChange["previous"],
) {
  const stat = await statIfPresent(file);
  const installed =
    stat !== undefined &&
    stat.isFile() &&
    (stat.mode & 0o111n) !== 0n &&
    revisionKey(stat) !== write.object &&
    sha256Hex(await fs.readFile(file)) === write.pending?.digest;
  await changeShellWrites({
    remove: [write.id],
    previous,
    add: installed ? installedWrite(write.location, stat) : undefined,
  });
}

export async function withRestrictedShellWrite<T>(
  file: string,
  contents: string | Buffer,
  write: () => Promise<T>,
): Promise<T> {
  const before = process.platform === "win32" ? undefined : await statIfPresent(file);
  if (!before?.isFile() || !(before.mode & 0o111n)) {
    return await write();
  }
  const record = {
    id: randomUUID(),
    location: entryKey(await fs.realpath(file)),
    object: revisionKey(before),
    pending: {
      pid: process.pid,
      start: getProcessInstanceStartTime(process.pid),
      digest: sha256Hex(contents),
    },
  };
  const previous = await fs.open(file, "r").catch(() => undefined);
  try {
    await changeShellWrites({ remove: [], add: record });
    try {
      return await write();
    } finally {
      const old = await previous?.stat({ bigint: true });
      await settleWrite(
        record,
        file,
        old ? { object: restrictedShellObjectKey(old), linked: old.nlink > 0n } : undefined,
      );
    }
  } finally {
    await previous?.close();
  }
}

export async function reconcileRestrictedShellWrites(writes: ShellWrite[], file: string) {
  const location = entryKey(await fs.realpath(file));
  const obsolete: string[] = [];
  let changed = false;
  const current = restrictedShellObjectKey(await fs.stat(file, { bigint: true }));
  for (const write of writes) {
    if (write.location !== location) {
      continue;
    }
    if (write.pending) {
      const { pid, start } = write.pending;
      const active = getProcessInstanceStartTime(pid);
      if (isPidDefinitelyDead(pid) || (start !== null && active !== null && start !== active)) {
        await settleWrite(write, file);
        changed = true;
      }
    } else if (!write.aliased && write.object !== current) {
      obsolete.push(write.id);
    }
  }
  if (obsolete.length) {
    await changeShellWrites({ remove: obsolete });
    changed = true;
  }
  return changed ? await readRestrictedShellWrites() : writes;
}

export function matchRestrictedShellWrite(
  writes: readonly ShellWrite[],
  file: string,
  stat: BigIntStats,
) {
  const object = restrictedShellObjectKey(stat);
  const location = writes.some((write) => write.pending) ? entryKey(file) : undefined;
  return writes.some((write) =>
    write.pending ? write.location === location : write.object === object,
  );
}
