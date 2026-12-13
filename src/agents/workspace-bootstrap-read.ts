import { readFileDescriptorBounded } from "../infra/boundary-file-read.js";
import { MAX_IDENTITY_FILE_BYTES } from "./identity-file.js";
import {
  DEFAULT_IDENTITY_FILENAME,
  type WorkspaceBootstrapFile,
} from "./workspace-bootstrap-policy.js";

// Workspace bootstrap files are model context, not arbitrary attachments. Keep every
// read path on the same bound so compaction and sandbox copies cannot bypass it.
export const MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES = 2 * 1024 * 1024;

export function workspaceBootstrapFileMaxBytes(name: string): number {
  return name === DEFAULT_IDENTITY_FILENAME
    ? MAX_IDENTITY_FILE_BYTES
    : MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES;
}

export async function readWorkspaceBootstrapFile(fd: number, name: string): Promise<string> {
  return (await readFileDescriptorBounded(fd, workspaceBootstrapFileMaxBytes(name))).toString(
    "utf-8",
  );
}

/** A guarded-read diagnostic is not the workspace instructions it replaced. */
export function isUnreadableWorkspaceBootstrapFile(file: WorkspaceBootstrapFile): boolean {
  return !file.missing && file.content?.startsWith("[UNREADABLE: ") === true;
}
