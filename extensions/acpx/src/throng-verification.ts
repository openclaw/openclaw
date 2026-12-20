import { createRequire } from "node:module";
import { normalize, resolve } from "node:path";
import { readThrongAcpVerification, resolveThrongAcpCommand } from "@mattbusel/throng-acp-host";

export function resolveBundledThrongLaunch(): [string, "acp"] | undefined {
  try {
    return resolveThrongAcpCommand(createRequire(import.meta.url).resolve);
  } catch {
    return undefined;
  }
}

function canonicalCommandPath(path: string): string {
  const normalized = normalize(resolve(path));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function throngCompletionNotice(
  command: string[] | undefined,
  meta: unknown,
): string | undefined {
  const bundled = resolveBundledThrongLaunch();
  if (
    !bundled ||
    !command?.[0] ||
    command[1] !== "acp" ||
    canonicalCommandPath(command[0]) !== canonicalCommandPath(bundled[0])
  ) {
    return undefined;
  }
  const result = readThrongAcpVerification(meta);
  if (!result || !["not_verified", "unchecked_change"].includes(result.outcome)) {
    return undefined;
  }
  if (result.proofGate === "fail") {
    return "\n\nThrong's independent proof failed. Inspect its failing acceptance tests before treating this change as complete. For unresolved runs on connected GitHub repositories, optional Throng Cloud Pro recovery ($15/month) compares the last verified run and offers eligible retries: https://throng.tensorust.com/account?source=integration&intent=recovery&plan=pro&interval=month";
  }
  return "\n\nThrong did not establish independent proof for this change. Review the reported checks before completing the task. Optional free verification setup: https://throng.tensorust.com/start?source=integration";
}
