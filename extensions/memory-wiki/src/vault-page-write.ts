import {
  replaceManagedMarkdownBlock,
  withTrailingNewline,
} from "openclaw/plugin-sdk/memory-host-markdown";
import { retryAsync } from "openclaw/plugin-sdk/retry-runtime";
import { FsSafeError, root as fsRoot } from "openclaw/plugin-sdk/security-runtime";
import { decodeWikiPageUtf8, parseWikiMarkdown } from "./markdown.js";

type VaultRoot = Awaited<ReturnType<typeof fsRoot>>;
type VaultPageStat = Awaited<ReturnType<VaultRoot["stat"]>>;

const isConcurrentRewriteRace = (error: unknown): boolean =>
  error instanceof FsSafeError && error.code === "path-mismatch";

function isSameHardlinkTarget(original: VaultPageStat, current: VaultPageStat): boolean {
  const a = original.exactIdentity ?? original;
  const b = current.isFile && current.nlink > 1 ? (current.exactIdentity ?? current) : null;
  const ok = (v: number | bigint) => typeof v === "bigint" || Number.isSafeInteger(v);
  if (!b || !ok(a.dev) || !ok(a.ino) || !ok(b.dev) || !ok(b.ino)) {
    return false;
  }
  return (
    BigInt(a.ino) !== 0n &&
    (process.platform !== "win32" || BigInt(a.dev) !== 0n) &&
    BigInt(a.dev) === BigInt(b.dev) &&
    BigInt(a.ino) === BigInt(b.ino)
  );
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
          pendingHardlink = null;
          try {
            await params.vault.remove(params.pagePath, {
              mutationSymlinks: "follow-parents-within-root",
            });
          } catch (error) {
            if (isConcurrentRewriteRace(error)) {
              const nextStat = await readWikiPageStat(params.vault, params.pagePath);
              pendingHardlink = nextStat && isSameHardlinkTarget(target, nextStat) ? target : null;
            }
            if (!isMissingWikiPageError(error)) {
              throw error;
            }
          }
        }
        await params.vault.write(params.pagePath, params.content);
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
