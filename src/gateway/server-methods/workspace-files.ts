import path from "node:path";
import { detectMime } from "@openclaw/media-core/mime";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type {
  SessionFileBrowserEntry,
  SessionFileBrowserResult,
  SessionFileEntry,
  SessionFileRelevance,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveToCwd as resolveSessionToolPathToCwd } from "../../agents/sessions/tools/path-utils.js";
import { insideGitCheckout } from "../../agents/worktrees/git.js";
import { FsSafeError } from "../../infra/fs-safe.js";
import { isPathInside } from "../../infra/path-guards.js";
import { BROWSER_IMAGE_MIME_TYPES } from "../../shared/browser-image-mime-types.js";
import { isWorkspaceScratchPath, SCRATCH_EXPIRED_MESSAGE } from "../../shared/scratch-expiry.js";
import { foldSearchCase } from "../../shared/search-case.js";
import {
  WORKSPACE_IMAGE_PREVIEW_MAX_BYTES,
  WORKSPACE_PREVIEW_MAX_BYTES,
} from "../workspace-file-limits.js";
import { resolveSessionFileReadTarget, type SessionFileReadBoundary } from "./session-file-read.js";
import {
  decodeUtf8Strict,
  listWorkspacePath,
  normalizeRelativePath,
  openWorkspaceRoot,
  readWorkspaceFile,
  readWorkspaceFilePrefix,
  resolveWorkspacePath,
  sortDirents,
  sortWorkspaceEntries,
  statWorkspacePath,
  toUpdatedAtMs,
  toWorkspaceBrowserEntry,
  type WorkspaceRoot,
  updateWorkspaceFile,
  type WorkspaceFileUpdateResult,
  workspaceRelativePath,
} from "./workspace-fs.js";

export type TouchedFile = { path: string; kind: "modified" | "read" };
export type LoadedSessionFiles = SessionFileReadBoundary & {
  diffCwd?: string;
  files: TouchedFile[];
};
const MAX_BROWSER_ENTRIES = 250;
const MAX_SEARCH_ENTRIES = 500;
const MAX_SEARCH_VISITED_ENTRIES = 5_000;
// Matches file-type's documented default buffer sample while keeping metadata
// classification independent from the 256 KiB inline-content cap.
const MIME_SNIFF_PREFIX_BYTES = 4_100;
// Mirrors IMAGE_EXTENSIONS in agents-workspace.ts so oversized images can be
// inlined up to the image preview cap instead of falling back to a 4 KiB
// prefix sniff that cannot render.
const IMAGE_PREVIEW_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".gif",
  ".heic",
  ".heif",
  ".jpeg",
  ".jpg",
  ".png",
  ".webp",
]);
const DETECTED_TEXT_MIME_TYPES = new Set([
  "application/rtf",
  "application/xml",
  "application/x-ms-regedit",
  "model/stl",
]);
const SEARCH_IGNORED_DIRS = new Set([".git", ".hg"]);
const SEARCH_INCOMPLETE_DIRS = new Set([
  ".next",
  ".turbo",
  ".yarn",
  "coverage",
  "dist",
  "node_modules",
]);

function resolveTouchedFilePath(params: {
  root: string | undefined;
  fileRoot: string | undefined;
  filePath: string;
}): string | undefined {
  if (!params.root) {
    return undefined;
  }
  const base = params.fileRoot ?? params.root;
  const resolved = resolveSessionToolPathToCwd(params.filePath, base);
  if (!isPathInside(params.root, resolved)) {
    return undefined;
  }
  return resolved;
}

export function resolveFileRoot(params: {
  root: string | undefined;
  spawnedCwd: string | undefined;
}): string | undefined {
  if (!params.root) {
    return undefined;
  }
  if (!params.spawnedCwd) {
    return params.root;
  }
  const resolvedCwd = path.resolve(params.spawnedCwd);
  const resolvedRoot = path.resolve(params.root);
  return isPathInside(resolvedRoot, resolvedCwd) ? params.spawnedCwd : params.root;
}

function buildSessionRelevanceMap(
  files: readonly TouchedFile[],
  root: string | undefined,
  fileRoot: string | undefined,
): Map<string, SessionFileRelevance> {
  const relevance = new Map<string, SessionFileRelevance>();
  if (!root) {
    for (const file of files) {
      relevance.set(normalizeRelativePath(file.path), file.kind);
    }
    return relevance;
  }
  for (const file of files) {
    const resolved = resolveTouchedFilePath({ root, fileRoot, filePath: file.path });
    if (!resolved) {
      continue;
    }
    relevance.set(workspaceRelativePath(root, resolved), file.kind);
  }
  return relevance;
}

function displayNameForPath(filePath: string): string {
  return path.basename(filePath) || filePath;
}

function isDetectedTextMime(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType.endsWith("+xml") ||
    DETECTED_TEXT_MIME_TYPES.has(mimeType)
  );
}

export async function populateSessionFilePreview(
  entry: SessionFileEntry,
  buffer: Buffer,
): Promise<void> {
  const mimeType = await detectMime({ buffer });
  if (mimeType && BROWSER_IMAGE_MIME_TYPES.has(mimeType)) {
    entry.mimeType = mimeType;
    entry.contentEncoding = "base64";
    entry.previewKind = "image";
    entry.content = buffer.toString("base64");
    return;
  }
  const text = decodeUtf8Strict(buffer);
  if ((!mimeType || isDetectedTextMime(mimeType)) && text !== undefined) {
    entry.mimeType = mimeType ?? "text/plain";
    entry.contentEncoding = "utf8";
    entry.previewKind = "text";
    entry.content = text;
    // The hash doubles as the sessions.files.set CAS token. Binary files
    // never receive one, so replacement characters cannot be saved back.
    entry.hash = sha256Hex(buffer);
    return;
  }
  entry.previewKind = "unsupported";
  if (mimeType) {
    entry.mimeType = mimeType;
  }
}

async function toSessionFileEntry(
  touched: TouchedFile,
  root: string | undefined,
  fileRoot: string | undefined,
  opts: {
    includeContent?: boolean;
    /** Without content, still open the file so the reader's admission rules decide "missing". */
    admitRead?: boolean;
    workspaceRoot?: WorkspaceRoot;
    readRoot?: string;
    assertCurrent?: () => void;
    authorizeHostRead?: () => Promise<boolean>;
    onOutsideBoundary?: () => void;
  } = {},
): Promise<SessionFileEntry | undefined> {
  const target = await resolveSessionFileReadTarget(
    { root, fileRoot, readRoot: opts.readRoot, authorizeHostRead: opts.authorizeHostRead },
    touched.path,
  );
  const base = {
    path: touched.path,
    name: displayNameForPath(touched.path),
    kind: touched.kind,
  } satisfies Pick<SessionFileEntry, "path" | "name" | "kind">;
  if (!target || target === "outside_session_boundary") {
    if (target === "outside_session_boundary") {
      opts.onOutsideBoundary?.();
    }
    return { ...base, missing: true };
  }
  const browserPath = target.path;
  const readRoot = target.outside ? target.root : (opts.workspaceRoot ?? target.root);
  const stat = await statWorkspacePath(readRoot, browserPath, opts.assertCurrent);
  // Confirmed directories belong to the browser, not file-only activity.
  if (stat?.isDirectory && !opts.includeContent) {
    return undefined;
  }
  if (!stat?.isFile) {
    return {
      ...base,
      name:
        !stat && isWorkspaceScratchPath(target.absolutePath)
          ? `${SCRATCH_EXPIRED_MESSAGE}: ${base.name}`
          : base.name,
      missing: true,
    };
  }
  const entry: SessionFileEntry = {
    ...base,
    ...(target.outside ? { path: target.absolutePath } : {}),
    workspacePath: target.outside ? target.absolutePath : browserPath,
    missing: false,
    size: stat.size,
    updatedAtMs: toUpdatedAtMs(stat.mtimeMs),
  };
  if (!opts.includeContent) {
    if (opts.admitRead && !(await readWorkspaceFilePrefix(readRoot, browserPath, 1))) {
      return { ...base, missing: true };
    }
    return entry;
  }
  // Images may be inlined up to the image preview cap, but only when the
  // content is verified as a browser-safe image (MIME sniff on the prefix,
  // not the extension alone).  Remote bridges report prefix reads as
  // "unsupported"; when content verification is unavailable the generic
  // preview cap is retained instead of trusting the extension, preserving
  // the remote-preview contract (PR #159895) that kept existing limits.
  const extIsImage = IMAGE_PREVIEW_EXTENSIONS.has(path.extname(browserPath).toLowerCase());
  let previewCap = WORKSPACE_PREVIEW_MAX_BYTES;
  if (extIsImage) {
    const sniff = await readWorkspaceFilePrefix(readRoot, browserPath, MIME_SNIFF_PREFIX_BYTES);
    if (sniff && sniff !== "unsupported") {
      const sniffMime = await detectMime({ buffer: sniff.buffer });
      if (sniffMime && BROWSER_IMAGE_MIME_TYPES.has(sniffMime)) {
        previewCap = WORKSPACE_IMAGE_PREVIEW_MAX_BYTES;
      }
    }
  }
  const inline = stat.size <= previewCap;
  const read = inline
    ? await readWorkspaceFile(readRoot, browserPath, {
        maxBytes: previewCap,
        assertCurrent: opts.assertCurrent,
      })
    : await readWorkspaceFilePrefix(readRoot, browserPath, MIME_SNIFF_PREFIX_BYTES);
  if (!read) {
    return { ...base, missing: true };
  }
  if (read === "too-large" || read === "unsupported") {
    return entry;
  }
  entry.workspacePath = target.outside ? target.absolutePath : read.canonicalPath;
  entry.size = read.stat.size;
  entry.updatedAtMs = toUpdatedAtMs(read.stat.mtimeMs);
  if (inline) {
    await populateSessionFilePreview(entry, read.buffer);
    if (read.readOnly || target.outside) {
      delete entry.hash;
    }
  } else {
    const mimeType = await detectMime({ buffer: read.buffer });
    const prefixIsText = decodeUtf8Strict(read.buffer) !== undefined;
    if (!prefixIsText || (mimeType && !isDetectedTextMime(mimeType))) {
      entry.previewKind = "unsupported";
      if (mimeType) {
        entry.mimeType = mimeType;
      }
    }
  }
  return entry;
}

function resolveSessionFileCandidates(params: {
  root: string;
  fileRoot: string | undefined;
  filePath: string;
}): string[] {
  return [
    resolveTouchedFilePath(params),
    resolveWorkspacePath(params.root, params.filePath),
  ].filter((candidate, index, all): candidate is string => {
    return candidate !== undefined && all.indexOf(candidate) === index;
  });
}

/**
 * Runs Files searches over one ordered workspace walk. Each search stops, incomplete, where it
 * would alone: before its next entry once it holds MAX_SEARCH_ENTRIES matches or the walk has
 * visited MAX_SEARCH_VISITED_ENTRIES. Results keep the order of `searches`.
 */
export async function searchWorkspaceEntries(
  readRoot: string | WorkspaceRoot,
  searches: readonly string[],
  relevance?: ReadonlyMap<string, SessionFileRelevance>,
  assertCurrent?: () => void,
) {
  // Normalize comparison text only; on-disk filenames stay original.
  const results = searches.map((search) => ({
    query: foldSearchCase(search).normalize("NFC"),
    // SAFETY: each search starts with an empty list populated only with browser entries.
    entries: [] as SessionFileBrowserEntry[],
    truncated: false,
    open: true,
  }));
  // All open searches started together and have seen every visited entry.
  // A search that reaches its match cap closes without stopping the others.
  let visited = 0;
  const shouldStop = () => {
    let open = false;
    for (const result of results) {
      if (
        result.open &&
        (result.entries.length >= MAX_SEARCH_ENTRIES || visited >= MAX_SEARCH_VISITED_ENTRIES)
      ) {
        result.open = false;
        result.truncated = true;
      }
      open ||= result.open;
    }
    return !open;
  };
  // Visit shallow entries before an earlier subtree can spend the walk budget.
  const pending: string[] = [""];
  while (pending.length > 0) {
    if (shouldStop()) {
      break;
    }
    const dir = pending.shift()!;
    const dirents = await listWorkspacePath(readRoot, dir, assertCurrent);
    if (!dirents) {
      continue;
    }
    const children: string[] = [];
    for (const dirent of sortDirents(dirents)) {
      if (shouldStop()) {
        break;
      }
      visited += 1;
      const browserPath = dir ? `${dir}/${dirent.name}` : dirent.name;
      const folded = foldSearchCase(browserPath).normalize("NFC");
      for (const result of results) {
        if (result.open && folded.includes(result.query)) {
          const entry = toWorkspaceBrowserEntry(browserPath, dirent, relevance);
          if (entry) {
            result.entries.push(entry);
          }
        }
      }
      if (dirent.isDirectory) {
        if (SEARCH_INCOMPLETE_DIRS.has(dirent.name)) {
          // The public result only has a boolean completeness signal. A skipped
          // directory can contain another filename match, so searches that saw
          // one must not be presented as workspace-wide unique.
          for (const result of results) {
            result.truncated ||= result.open;
          }
        } else if (!SEARCH_IGNORED_DIRS.has(dirent.name)) {
          children.push(browserPath);
        }
      }
    }
    pending.push(...children);
  }
  return results.map(({ entries, truncated }) => ({ entries, truncated }));
}

export async function listSessionWorkspaceFiles(
  params: LoadedSessionFiles & {
    path?: string;
    search?: string;
    assertCurrent?: () => void;
  },
) {
  const root = params.root;
  const workspaceRoot = root ? await openWorkspaceRoot(params.readRoot ?? root) : undefined;
  const gitCheckout =
    workspaceRoot && "access" in workspaceRoot
      ? undefined
      : params.diffCwd
        ? await insideGitCheckout(params.diffCwd)
        : undefined;
  const allowOutside =
    root &&
    params.files.some(
      (file) => !resolveTouchedFilePath({ root, fileRoot: params.fileRoot, filePath: file.path }),
    ) &&
    (await params.authorizeHostRead?.());
  const workspaceFiles =
    root && !allowOutside
      ? params.files.filter((file) =>
          Boolean(resolveTouchedFilePath({ root, fileRoot: params.fileRoot, filePath: file.path })),
        )
      : params.files;
  const files = await Promise.all(
    workspaceFiles.map((file) =>
      toSessionFileEntry(file, params.root, params.fileRoot, {
        workspaceRoot,
        assertCurrent: params.assertCurrent,
        authorizeHostRead: params.authorizeHostRead,
      }),
    ),
  );
  const { assertCurrent, fileRoot, path: requestedPath, search: requestedSearch } = params;
  const browser = await (async (): Promise<SessionFileBrowserResult | undefined> => {
    if (!root) {
      return undefined;
    }
    const search = normalizeOptionalString(requestedSearch);
    const relevance = buildSessionRelevanceMap(workspaceFiles, root, fileRoot);
    const readRoot = workspaceRoot ?? root;
    if (search) {
      const { entries, truncated } = (
        await searchWorkspaceEntries(readRoot, [search], relevance, assertCurrent)
      )[0]!;
      return {
        path: "",
        search,
        entries: sortWorkspaceEntries(entries),
        ...(truncated ? { truncated } : {}),
      };
    }
    const browserPath = normalizeRelativePath(requestedPath);
    const resolved = resolveWorkspacePath(root, browserPath);
    if (!resolved) {
      return undefined;
    }
    // Local roots are admitted directories; listing rechecks their identity.
    if (
      (browserPath || !workspaceRoot || "access" in workspaceRoot) &&
      !(await statWorkspacePath(readRoot, browserPath, assertCurrent))?.isDirectory
    ) {
      return undefined;
    }
    const dirents = await listWorkspacePath(readRoot, browserPath, assertCurrent);
    if (!dirents) {
      return undefined;
    }
    const entries = sortDirents(dirents)
      .slice(0, MAX_BROWSER_ENTRIES + 1)
      .map((dirent) => {
        const entryPath = browserPath ? `${browserPath}/${dirent.name}` : dirent.name;
        return toWorkspaceBrowserEntry(entryPath, dirent, relevance);
      })
      .filter((entry): entry is SessionFileBrowserEntry => Boolean(entry));
    const parent = path.dirname(browserPath);
    return {
      path: browserPath,
      ...(browserPath ? { parentPath: parent === "." ? "" : parent } : {}),
      entries: sortWorkspaceEntries(entries.slice(0, MAX_BROWSER_ENTRIES)),
      ...(entries.length > MAX_BROWSER_ENTRIES ? { truncated: true } : {}),
    };
  })();
  return {
    ...(root ? { root } : {}),
    ...(gitCheckout === undefined ? {} : { gitCheckout }),
    files: files.filter((file) => file !== undefined),
    ...(browser ? { browser } : {}),
  };
}

export async function getSessionWorkspaceFile(
  params: LoadedSessionFiles & {
    path: string;
    assertCurrent?: () => void;
    includeContent?: boolean;
    admitRead?: boolean;
  },
): Promise<{ root?: string; file?: SessionFileEntry; reason?: "outside_session_boundary" }> {
  let outsideBoundary = false;
  const options = {
    readRoot: params.readRoot,
    includeContent: params.includeContent !== false,
    admitRead: params.admitRead,
    assertCurrent: params.assertCurrent,
    authorizeHostRead: params.authorizeHostRead,
    onOutsideBoundary: () => {
      outsideBoundary = true;
    },
  };
  let touched = params.files.find((file) => file.path === params.path);
  if (!touched) {
    if (!params.root) {
      return {};
    }
    // Any in-root file is previewable; fs-safe enforces containment and read bounds.
    const candidates = resolveSessionFileCandidates({
      root: params.root,
      fileRoot: params.fileRoot,
      filePath: params.path,
    });
    if (
      candidates.length > 0 &&
      resolveTouchedFilePath({
        root: params.root,
        fileRoot: params.fileRoot,
        filePath: params.path,
      })
    ) {
      const relevance = buildSessionRelevanceMap(params.files, params.root, params.fileRoot);
      for (const candidate of candidates) {
        const browserPath = workspaceRelativePath(params.root, candidate);
        const sessionKind = relevance.get(browserPath);
        const file = await toSessionFileEntry(
          {
            path: browserPath,
            kind: sessionKind === "modified" ? "modified" : "read",
          },
          params.root,
          params.root,
          options,
        );
        if (file && !file.missing) {
          return { root: params.root, file };
        }
      }
      return { root: params.root };
    }
    touched = { path: params.path, kind: "read" };
  }
  const file = await toSessionFileEntry(touched, params.root, params.fileRoot, options);
  return {
    ...(params.root ? { root: params.root } : {}),
    file,
    ...(outsideBoundary ? { reason: "outside_session_boundary" as const } : {}),
  };
}

export async function setSessionWorkspaceFile(params: {
  root?: string;
  fileRoot?: string;
  path: string;
  content: string;
  expectedHash: string;
  assertCurrent?: () => void;
}) {
  // Reject content the preview cannot round-trip, before encoding oversized input.
  if (params.content.includes("\0")) {
    return { status: "unsafe" as const };
  }
  const size = Buffer.byteLength(params.content, "utf8");
  if (size > WORKSPACE_PREVIEW_MAX_BYTES) {
    return { status: "too-large" as const, size };
  }
  if (Buffer.from(params.content, "utf8").toString("utf8") !== params.content) {
    return { status: "unsafe" as const };
  }
  if (!params.root) {
    return { status: "missing" as const };
  }
  const candidates = resolveSessionFileCandidates({
    root: params.root,
    fileRoot: params.fileRoot,
    filePath: params.path,
  });
  let browserPath: string | undefined;
  for (const candidate of candidates) {
    const candidatePath = workspaceRelativePath(params.root, candidate);
    const stat = await statWorkspacePath(params.root, candidatePath);
    if (stat?.isFile) {
      browserPath = candidatePath;
      break;
    }
  }
  if (!browserPath) {
    return { status: "missing" as const };
  }
  let update: WorkspaceFileUpdateResult;
  try {
    update = await updateWorkspaceFile(
      params.root,
      browserPath,
      params.content,
      params.expectedHash,
      params.assertCurrent,
    );
  } catch (error) {
    if (!(error instanceof FsSafeError)) {
      throw error;
    }
    return { status: "unsafe" as const };
  }
  if (update.status !== "updated") {
    return update;
  }
  return {
    status: "updated" as const,
    root: params.root,
    file: {
      path: params.path,
      workspacePath: update.canonicalPath,
      name: displayNameForPath(update.canonicalPath),
      kind: "modified" as const,
      missing: false,
      size: update.stat.size,
      updatedAtMs: toUpdatedAtMs(update.stat.mtimeMs),
      hash: update.hash,
    },
  };
}
