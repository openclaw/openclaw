import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { decodeUtf8Strict } from "../../infra/workspace-text-search.js";
import type { LocalWorkspaceCustody } from "../worker-environments/local-workspace-types.js";
import { gitFileMode } from "../worker-environments/workspace-manifest.js";
import {
  readWorkspaceFile,
  updateWorkspaceFile,
  type WorkspaceFileUpdateResult,
} from "./workspace-fs.js";

async function localVersion(root: string, path: string, assertCurrent?: () => void) {
  const file = await readWorkspaceFile(root, path, { assertCurrent });
  if (
    !file ||
    file === "too-large" ||
    file.readOnly ||
    file.stat.mode === undefined ||
    file.canonicalPath !== path ||
    decodeUtf8Strict(file.buffer) === undefined
  ) {
    return undefined;
  }
  return { hash: sha256Hex(file.buffer), mode: gitFileMode(file.stat.mode) };
}

// A guest digest alone cannot protect an administrator edit made after preview.
// Bind Files' compare-and-swap token to both sides of this pending result.
export async function managedFileVersion(
  root: string,
  path: string,
  ref: string,
  guestHash: string,
  guestMode: number,
  assertCurrent?: () => void,
) {
  const canonical = await localVersion(root, path, assertCurrent);
  if (!canonical || canonical.mode !== gitFileMode(guestMode)) {
    return undefined;
  }
  const hash = sha256Hex(JSON.stringify([ref, path, canonical.mode, canonical.hash, guestHash]));
  return { hash, canonical };
}

export async function resolveManagedFileConflict(params: {
  root: string;
  path: string;
  content: string;
  expectedHash: string;
  custody: LocalWorkspaceCustody;
  assertCurrent?: () => void;
}): Promise<WorkspaceFileUpdateResult> {
  const { root, path, custody, content, assertCurrent } = params;
  const conflict = custody.fileConflict;
  if (!conflict || !custody.projectionPath || !conflict.paths.includes(path)) {
    return { status: "unsafe" };
  }
  const guest = await localVersion(custody.projectionPath, path, assertCurrent);
  if (!guest) {
    return { status: "unsafe" };
  }
  const version = await managedFileVersion(
    root,
    path,
    conflict.ref,
    guest.hash,
    guest.mode,
    assertCurrent,
  );
  if (!version) {
    return { status: "unsafe" };
  }
  if (version.hash !== params.expectedHash) {
    return { status: "conflict", currentHash: version.hash };
  }

  // Reserve before either write. A crash between them keeps both copies available
  // for review, and settlement cannot replay the old patch over the new text.
  assertCurrent?.();
  await conflict.reserve(path, sha256Hex(content), version.canonical.mode);
  const saved = await updateWorkspaceFile(
    root,
    path,
    content,
    version.canonical.hash,
    assertCurrent,
  );
  if (saved.status !== "updated") {
    return saved;
  }
  const projected = await updateWorkspaceFile(
    custody.projectionPath,
    path,
    content,
    guest.hash,
    assertCurrent,
  );
  if (projected.status !== "updated") {
    return projected;
  }
  await conflict.settle(path);
  return saved;
}
