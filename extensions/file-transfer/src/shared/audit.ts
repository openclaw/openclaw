import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appendRegularFile } from "openclaw/plugin-sdk/security-runtime";
import type { FileTransferNodeInvokeCommand } from "./node-invoke-policy-commands.js";

export type FileTransferAuditOp = FileTransferNodeInvokeCommand;

type FileTransferAuditDecision =
  | "allowed"
  | "allowed:once"
  | "allowed:always"
  | "denied:no_policy"
  | "denied:policy"
  | "denied:approval"
  | "denied:command_not_allowed"
  | "denied:symlink_escape"
  | "error";

type FileTransferAuditRecord = {
  timestamp: string;
  op: FileTransferAuditOp;
  nodeId: string;
  nodeDisplayName?: string;
  requestedPath: string;
  canonicalPath?: string;
  decision: FileTransferAuditDecision;
  errorCode?: string;
  errorMessage?: string;
  sizeBytes?: number;
  sha256?: string;
  durationMs?: number;
  requesterAgentId?: string;
  sessionKey?: string;
  reason?: string;
};

let auditDirPromise: Promise<string> | null = null;

async function ensureAuditDir(): Promise<string> {
  auditDirPromise ??= (async () => {
    const dir = path.join(os.homedir(), ".openclaw", "audit");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  })().catch((error: unknown) => {
    auditDirPromise = null;
    throw error;
  });
  return auditDirPromise;
}

function auditFilePath(dir: string): string {
  return path.join(dir, "file-transfer.jsonl");
}

export async function appendFileTransferAudit(
  record: Omit<FileTransferAuditRecord, "timestamp">,
): Promise<void> {
  try {
    const dir = await ensureAuditDir();
    const line = `${JSON.stringify({
      timestamp: new Date().toISOString(),
      ...record,
    })}\n`;
    await appendRegularFile({
      filePath: auditFilePath(dir),
      content: line,
      rejectSymlinkParents: true,
    });
  } catch (e) {
    console.warn(`[file-transfer:audit] append failed: ${String(e)}`);
  }
}
