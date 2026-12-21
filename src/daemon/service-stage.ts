/** Native writer facts are evidence, never serialized lifecycle authority. */
import fs from "node:fs/promises";
import path from "node:path";
import { readRegularFile, sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { replaceFileAtomic } from "@openclaw/fs-safe/atomic";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { z } from "zod";
import { ignoreMissingPath } from "../infra/errno.js";
import { assertGatewayServiceUpdateCurrent } from "./service-update-authority.js";

// Numbers retain legacy provenance; only newly observed IDs become exact strings.
const identityField = z.union([
  z.string().regex(/^(0|-?[1-9][0-9]*)$/),
  z.number().nonnegative().refine(Number.isInteger),
]);

const fileState = z.strictObject({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.number().int().nonnegative(),
  dev: identityField,
  ino: identityField,
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().finite(),
  ctimeMs: z.number().finite(),
});
const definitionFile = z.strictObject({
  sourcePath: z.string().max(4096).refine(path.isAbsolute),
  before: fileState.nullable(),
  after: fileState.nullable(),
  prepared: fileState.nullable().optional(),
});
export const GatewayServiceDefinitionBackupReceiptSchema = z.strictObject({
  id: z.uuid(),
  files: z.array(definitionFile).min(1).max(4),
  guards: z.array(definitionFile.pick({ sourcePath: true, after: true })),
  task: z
    .strictObject({
      beforeSha256: fileState.shape.sha256,
      afterPolicySha256: fileState.shape.sha256,
      preparedXml: z.string().min(1).optional(),
      recoveredPolicy: z.enum(["previous", "prepared"]).optional(),
    })
    .optional(),
});
export type GatewayServiceDefinitionBackupReceipt = z.infer<
  typeof GatewayServiceDefinitionBackupReceiptSchema
>;
export type GatewayServiceDefinitionTransactionHooks = {
  preservePolicy?: readonly string[];
  assertCurrent: () => void;
  beforeWrite: () => Promise<void>;
  filePrepared: (sourcePath: string, temporaryPath: string | null) => Promise<void>;
  fileWritten: (sourcePath: string, contents: string | Uint8Array | null) => Promise<void>;
  taskWritten: (expectedXml: string) => Promise<void>;
  taskPrepared: (expectedXml: string) => Promise<void>;
};
type GatewayServiceFileState = z.infer<typeof fileState>;

/** Publishing can settle timestamps; the staged inode, mode and payload identify it. */
export function matchesServiceFilePublication(
  current: GatewayServiceFileState | null,
  prepared: GatewayServiceFileState,
): current is GatewayServiceFileState {
  return (
    current !== null &&
    (["dev", "ino"] as const).every((key) => {
      const retained = prepared[key];
      const observed = current[key];
      // Numeric stats exposed unsigned IDs; Node's bigint stats can be signed.
      // Legacy writers lost these bits: a same-double replacement is undetectable
      // until a successful observation/publication upgrades the receipt.
      return typeof retained === "number"
        ? (typeof observed === "number"
            ? observed
            : Number(BigInt.asUintN(64, BigInt(observed)))) === retained
        : observed === retained;
    }) &&
    (["sha256", "mode", "size"] as const).every((key) => current[key] === prepared[key])
  );
}

export function matchesServiceFileState(
  current: GatewayServiceFileState | null,
  retained: GatewayServiceFileState | null,
): boolean {
  return retained === null
    ? current === null
    : matchesServiceFilePublication(current, retained) &&
        current.mtimeMs === retained.mtimeMs &&
        current.ctimeMs === retained.ctimeMs;
}

/** Keep the live file runnable until a complete replacement is ready. */
export async function publishServiceFile(params: {
  filePath: string;
  contents: string | Uint8Array;
  mode: number;
  definitionTransaction?: GatewayServiceDefinitionTransactionHooks;
  beforeRename?: () => Promise<void>;
  assertCurrent?: () => void;
}): Promise<void> {
  const hooks = params.definitionTransaction;
  const dirMode = (await fs.stat(path.dirname(params.filePath))).mode & 0o7777;
  assertGatewayServiceUpdateCurrent();
  await replaceFileAtomic({
    filePath: params.filePath,
    content: params.contents,
    mode: params.mode,
    dirMode,
    tempPrefix: `.${path.basename(params.filePath)}.openclaw`,
    syncTempFile: true,
    syncParentDir: true,
    // Windows sharing violations must preserve the old launcher, never copy over it.
    copyFallbackOnPermissionError: false,
    fileSystem: {
      promises: {
        ...fs,
        rename: async (temporary, target) => {
          await params.beforeRename?.();
          await hooks?.beforeWrite();
          await hooks?.filePrepared(params.filePath, String(temporary));
          assertGatewayServiceUpdateCurrent();
          hooks?.assertCurrent();
          params.assertCurrent?.();
          await fs.rename(temporary, target);
        },
      },
    },
  });
  await hooks?.fileWritten(params.filePath, params.contents);
}

export async function removeReconcileBackups(primary: string): Promise<void> {
  const base = path.basename(primary);
  const names = await fs.readdir(path.dirname(primary)).catch(() => []);
  const ids = new Set(
    names.flatMap(
      (name) =>
        /^\.reconcile-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\.receipt)?\.bak$/u.exec(
          name.startsWith(`${base}.`) ? name.slice(base.length) : "",
        )?.[1] ?? [],
    ),
  );
  for (const id of ids) {
    const receiptFile = `${primary}.reconcile-${id}.receipt.bak`;
    try {
      const text = await fs.readFile(receiptFile, "utf8").catch(ignoreMissingPath);
      const receipt =
        text === undefined
          ? undefined
          : GatewayServiceDefinitionBackupReceiptSchema.parse(JSON.parse(text));
      if (receipt && (receipt.id !== id || receipt.files[0]?.sourcePath !== primary)) {
        continue;
      }
      const sources = [
        ...(receipt?.files.slice(1).map((source) => source.sourcePath) ?? []),
        ...(receipt?.task ? [`${primary}.task.xml`] : []),
        primary,
      ];
      for (const source of sources) {
        await fs.unlink(`${source}.reconcile-${id}.bak`).catch(ignoreMissingPath);
      }
      await fs.unlink(receiptFile).catch(ignoreMissingPath);
    } catch {}
  }
}

/** Follow read-only systemd drop-in inputs, never the writable unit itself. */
export async function resolveServiceInputPath(file: string): Promise<string> {
  const dropIn = file.endsWith(".conf") && path.basename(path.dirname(file)).endsWith("service.d");
  return dropIn ? await fs.realpath(file).catch(() => file) : file;
}

/** Read one regular file; publication owners compare it to retained write facts. */
export async function readServiceFileState(file: string): Promise<GatewayServiceFileState | null> {
  const before = await fs
    .lstat(file, { bigint: true })
    .catch((error: unknown) => ignoreMissingPath(error) ?? null);
  if (!before) {
    return null;
  }
  if (!before.isFile()) {
    throw new Error("Managed service artifact is not a regular file.");
  }
  const {
    buffer: contents,
    stat: opened,
    exactIdentity,
  } = await readRegularFile({ filePath: file });
  if (!sameFileIdentity(before, exactIdentity) || before.mode !== BigInt(opened.mode)) {
    throw new Error("Managed service artifact changed before inspection.");
  }
  const current = await fs.lstat(file, { bigint: true });
  if (!sameFileIdentity(exactIdentity, current) || BigInt(opened.mode) !== current.mode) {
    throw new Error("Managed service artifact changed during inspection.");
  }
  return {
    sha256: sha256Hex(contents),
    mode: opened.mode & 0o7777,
    dev: exactIdentity.dev.toString(),
    ino: exactIdentity.ino.toString(),
    size: contents.byteLength,
    mtimeMs: opened.mtimeMs,
    ctimeMs: opened.ctimeMs,
  };
}
