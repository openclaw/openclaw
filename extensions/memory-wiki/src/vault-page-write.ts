import fsSync from "node:fs";
import path from "node:path";
import {
  replaceManagedMarkdownBlock,
  withTrailingNewline,
} from "openclaw/plugin-sdk/memory-host-markdown";
import { retryAsync } from "openclaw/plugin-sdk/retry-runtime";
import { FsSafeError, root as fsRoot } from "openclaw/plugin-sdk/security-runtime";
import { decodeWikiPageUtf8, parseWikiMarkdown } from "./markdown.js";

type VaultRoot = Awaited<ReturnType<typeof fsRoot>>;
type VaultPageStat = Awaited<ReturnType<VaultRoot["stat"]>>;

class HardlinkTargetChangedError extends Error {}

const isConcurrentRewriteRace = (error: unknown): boolean =>
  error instanceof FsSafeError && error.code === "path-mismatch";

function resolveVaultPathSync(vault: VaultRoot, pagePath: string): string | null {
  if (!vault.rootReal || !pagePath || path.isAbsolute(pagePath)) {
    return null;
  }
  const target = path.resolve(vault.rootReal, pagePath);
  const rel = path.relative(vault.rootReal, target);
  return rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
    ? target
    : null;
}

function isSameHardlinkIdentity(
  original: VaultPageStat,
  current: { dev: number | bigint; ino: number | bigint },
): boolean {
  const a = original.exactIdentity ?? original;
  const ok = (v: number | bigint) => typeof v === "bigint" || Number.isSafeInteger(v);
  if (!ok(a.dev) || !ok(a.ino) || !ok(current.dev) || !ok(current.ino)) {
    return false;
  }
  return (
    BigInt(a.ino) !== 0n &&
    (process.platform !== "win32" || BigInt(a.dev) !== 0n) &&
    BigInt(a.dev) === BigInt(current.dev) &&
    BigInt(a.ino) === BigInt(current.ino)
  );
}

function assertSameHardlinkTargetSync(
  vault: VaultRoot,
  pagePath: string,
  original: VaultPageStat,
): void {
  const target = resolveVaultPathSync(vault, pagePath);
  if (!target) {
    throw new HardlinkTargetChangedError();
  }
  let current: fsSync.BigIntStats;
  try {
    current = fsSync.lstatSync(target, { bigint: true });
  } catch {
    throw new HardlinkTargetChangedError();
  }
  if (!current.isFile() || current.nlink <= 1n || !isSameHardlinkIdentity(original, current)) {
    throw new HardlinkTargetChangedError();
  }
}

function isHardlinkedPathAliasError(
  error: FsSafeError,
  vault: VaultRoot,
  pagePath: string,
): boolean {
  if (error.code !== "path-alias") {
    return false;
  }
  const target = resolveVaultPathSync(vault, pagePath);
  if (target) {
    try {
      if (fsSync.lstatSync(target, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  if (error.cause instanceof Error) {
    return /^hardlinked path\b/i.test(error.cause.message);
  }
  if (!target) {
    return false;
  }
  try {
    const parentReal = fsSync.realpathSync(path.dirname(target));
    const parentRel = path.relative(vault.rootReal, parentReal);
    if (parentRel === ".." || parentRel.startsWith(`..${path.sep}`) || path.isAbsolute(parentRel)) {
      return false;
    }
    const stat = fsSync.lstatSync(target, { bigint: true });
    return stat.isFile() && stat.nlink > 1n;
  } catch {
    return false;
  }
}

export async function readWikiPageStat(vault: VaultRoot, pagePath: string) {
  return vault.stat(pagePath).catch((error: unknown) => {
    if (
      error instanceof FsSafeError &&
      (error.code === "not-found" || error.code === "path-alias")
    ) {
      return null;
    }
    throw error;
  });
}

export function isMissingWikiPageError(error: unknown): boolean {
  return error instanceof FsSafeError && error.code === "not-found";
}

export async function readExistingWikiPage(
  read: () => Promise<string>,
  emptyOn: (error: unknown) => boolean,
  fallback: () => string = () => "",
): Promise<string> {
  try {
    return await read();
  } catch {
    try {
      return await read();
    } catch (error) {
      if (emptyOn(error)) {
        return fallback();
      }
      throw error;
    }
  }
}

export function readExistingWikiPageUtf8(
  vault: VaultRoot,
  relativePath: string,
  fallback: () => string,
): Promise<string> {
  return readExistingWikiPage(
    async () => decodeWikiPageUtf8(await vault.readBytes(relativePath), relativePath),
    isMissingWikiPageError,
    fallback,
  );
}

export async function writeManagedMarkdownFile(params: {
  rootDir: string;
  relativePath: string;
  title: string;
  startMarker: string;
  endMarker: string;
  body: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  params.signal?.throwIfAborted();
  const root = await fsRoot(params.rootDir);
  const original = await readExistingWikiPageUtf8(
    root,
    params.relativePath,
    () => `# ${params.title}\n`,
  );
  params.signal?.throwIfAborted();
  parseWikiMarkdown(original);
  const updated = replaceManagedMarkdownBlock({
    original,
    heading: "## Generated",
    startMarker: params.startMarker,
    endMarker: params.endMarker,
    body: params.body,
  });
  const rendered = withTrailingNewline(updated);
  if (rendered === original) {
    return false;
  }
  await root.write(params.relativePath, rendered);
  params.signal?.throwIfAborted();
  return true;
}

export async function writeGuardedVaultPage(params: {
  vault: VaultRoot;
  pagePath: string;
  content: string;
  pageStat: Awaited<ReturnType<VaultRoot["stat"]>> | null;
  pageLabel: string;
}): Promise<void> {
  let pendingHardlink =
    params.pageStat?.isFile && params.pageStat.nlink > 1 ? params.pageStat : null;
  try {
    await retryAsync(
      async () => {
        if (pendingHardlink) {
          const target = pendingHardlink;
          try {
            await params.vault.remove(params.pagePath, {
              mutationSymlinks: "reject",
              assertBeforeMutation: () => {
                assertSameHardlinkTargetSync(params.vault, params.pagePath, target);
              },
            });
            pendingHardlink = null;
          } catch (error) {
            if (error instanceof HardlinkTargetChangedError || isMissingWikiPageError(error)) {
              pendingHardlink = null;
            } else {
              throw error;
            }
          }
        }
        await params.vault.write(params.pagePath, params.content, {
          mutationSymlinks: "follow-parents-within-root",
        });
      },
      {
        attempts: 3,
        minDelayMs: 25,
        maxDelayMs: 50,
        label: `memory-wiki write ${params.pageLabel} ${params.pagePath}`,
        shouldRetry: isConcurrentRewriteRace,
      },
    );
  } catch (error) {
    if (error instanceof FsSafeError) {
      if (isHardlinkedPathAliasError(error, params.vault, params.pagePath)) {
        throw new Error(
          `Refusing to write ${params.pageLabel} (hardlink): ${params.pagePath}: destination changed to a hardlinked file; restore the destination as a standalone file before running the import again`,
          { cause: error },
        );
      }
      if (error.code !== "symlink" && error.code !== "path-alias") {
        throw new Error(
          `Refusing to write ${params.pageLabel} (${error.code}): ${params.pagePath}: ${error.message}`,
          { cause: error },
        );
      }
      throw new Error(`Refusing to write ${params.pageLabel} through symlink: ${params.pagePath}`, {
        cause: error,
      });
    }
    throw error;
  }
}
