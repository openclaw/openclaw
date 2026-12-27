import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import { normalizeCommandHeadLine } from "../command-normalize-primitives.js";
import type { CommandNormalizeOptions } from "../commands-registry.types.js";

const ABORT_MEMORY = resolveGlobalMap<string, boolean>(
  Symbol.for("openclaw.abortMemory"),
  "close-and-restart",
);
const ABORT_MEMORY_MAX = 2000;
const ABORT_REQUEST_RE = /^\/stop\s*[.!?！？…,，。;；:：'"’”`)\]}]*$/u;

export function isAbortRequestText(text?: string, options?: CommandNormalizeOptions): boolean {
  const preserveArguments = Boolean(options?.preserveArguments);
  const trimmed = preserveArguments ? text?.trimStart() : text?.trim();
  if (!trimmed?.startsWith("/")) {
    return false;
  }
  const newline = preserveArguments ? -1 : trimmed.indexOf("\n");
  const singleLine = newline === -1 ? trimmed : trimmed.slice(0, newline).trim();
  const multilineTail = newline === -1 ? undefined : trimmed.slice(newline + 1);
  const commandBody = normalizeCommandHeadLine(singleLine, options, preserveArguments);
  const lowered = commandBody.toLowerCase();
  if (lowered === "/stop") {
    return true;
  }
  const tokenMatch = commandBody.match(/^\/([^\s]+)(?:\s+([\s\S]+))?$/);
  if (tokenMatch?.[1]?.toLowerCase() === "stop") {
    return ABORT_REQUEST_RE.test(lowered);
  }
  if (multilineTail) {
    return false;
  }
  return ABORT_REQUEST_RE.test(lowered);
}

export function getAbortMemory(key: string): boolean | undefined {
  const normalized = key.trim();
  return normalized ? ABORT_MEMORY.get(normalized) : undefined;
}

export function setAbortMemory(key: string, value: boolean): void {
  const normalized = key.trim();
  if (!normalized) {
    return;
  }
  ABORT_MEMORY.delete(normalized);
  if (!value) {
    return;
  }
  ABORT_MEMORY.set(normalized, true);
  pruneMapToMaxSize(ABORT_MEMORY, ABORT_MEMORY_MAX);
}
