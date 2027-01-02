import { createHash } from "node:crypto";
import type fs from "node:fs";
import fsp from "node:fs/promises";
import type { SystemRunApprovalFileOperand } from "./exec-approvals-core.js";
import { realpathForExec } from "./exec-command-resolution.js";

export async function snapshotFileOperandAtPath(params: {
  argvIndex: number;
  filePath: string;
}): Promise<{ ok: true; snapshot: SystemRunApprovalFileOperand } | { ok: false; message: string }> {
  let realPath: string;
  let stat: fs.Stats;
  try {
    realPath = await realpathForExec(params.filePath);
    stat = await fsp.stat(realPath);
  } catch {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires an existing script operand",
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a file script operand",
    };
  }
  let sha256: string;
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fsp.constants;
    await using file = await fsp.open(realPath, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new Error("Script operand changed while opening");
    }
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
    sha256 = hash.digest("hex");
  } catch {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: approval requires a readable script operand",
    };
  }
  return { ok: true, snapshot: { argvIndex: params.argvIndex, path: realPath, sha256 } };
}
