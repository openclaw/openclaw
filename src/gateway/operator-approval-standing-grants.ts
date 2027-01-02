import { stableStringify } from "@openclaw/normalization-core";
import { buildSystemRunApprovalEnvBinding } from "../infra/system-run-approval-binding.js";

export function buildCronExecOperationBinding(params: {
  command: string;
  loginOperation?: string;
  cwd: string | null | undefined;
  env: Record<string, string> | undefined;
}): string {
  return stableStringify({
    v: 1,
    ...(params.loginOperation ? { loginOperation: params.loginOperation } : {}),
    command: params.loginOperation ? params.command : params.command.trim(),
    cwd: params.loginOperation ? (params.cwd ?? null) : params.cwd?.trim() || null,
    envHash: buildSystemRunApprovalEnvBinding(params.env).envHash,
  });
}

export function parseCronExecOperationBinding(binding: string): {
  command: string;
  cwd: string | null;
} | null {
  try {
    // SAFETY: fields stay unknown; the guards below validate before use.
    const parsed = JSON.parse(binding) as { v?: unknown; command?: unknown; cwd?: unknown };
    if (parsed.v !== 1 || typeof parsed.command !== "string") {
      return null;
    }
    return { command: parsed.command, cwd: typeof parsed.cwd === "string" ? parsed.cwd : null };
  } catch {
    return null;
  }
}
