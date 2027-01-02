import { parseStrictInteger } from "@openclaw/normalization-core/number-coercion";
import { applyPathPrepend } from "../infra/path-prepend.js";
import { parseEnvValue as stripQuotes } from "../secrets/shared.js";
import { sliceUtf16Safe } from "../utils.js";
import type { SandboxBackendHandle } from "./sandbox/backend-handle.types.js";
import type { ReadOnlyWorkspaceSkillMount } from "./sandbox/fs-bridge.types.js";
import { getSandboxStart } from "./sandbox/starting-context.js";
import type { SandboxContext } from "./sandbox/types.js";

const CHUNK_LIMIT = 8 * 1024;

export type BashSandboxConfig = {
  containerName: string;
  workspaceDir: string;
  containerWorkdir: string;
  workdirValidation?: SandboxBackendHandle["workdirValidation"];
  validateWorkdir?: SandboxBackendHandle["validateWorkdir"];
  discardPreparedWorkdir?: SandboxBackendHandle["discardPreparedWorkdir"];
  workdirRoots?: readonly string[];
  readOnlyWorkspaceSkillMounts?: readonly ReadOnlyWorkspaceSkillMount[];
  env?: Record<string, string>;
  ready?: ReturnType<typeof getSandboxStart>;
  prepareProcessCleanup?: SandboxBackendHandle["prepareProcessCleanup"];
  buildExecSpec?: SandboxBackendHandle["buildExecSpec"];
  finalizeExec?: SandboxBackendHandle["finalizeExec"];
  settleWorkspace?: () => Promise<void>;
  placement?: true;
  placementNodeId?: string;
  placementDeviceFolder?: true;
};

export function createBashSandboxConfig(
  sandbox: SandboxContext,
  readOnlyWorkspaceSkillMounts?: readonly ReadOnlyWorkspaceSkillMount[],
): BashSandboxConfig {
  const backend = sandbox.backend;
  return {
    containerName: sandbox.containerName,
    workspaceDir: sandbox.workspaceDir,
    containerWorkdir: sandbox.containerWorkdir,
    workdirValidation: backend?.workdirValidation,
    validateWorkdir: backend?.validateWorkdir?.bind(backend),
    discardPreparedWorkdir: backend?.discardPreparedWorkdir?.bind(backend),
    workdirRoots: backend?.workdirRoots,
    readOnlyWorkspaceSkillMounts,
    env: backend?.env ?? sandbox.docker.env,
    ready: backend && getSandboxStart(backend),
    prepareProcessCleanup: backend?.prepareProcessCleanup?.bind(backend),
    buildExecSpec: backend?.buildExecSpec.bind(backend),
    finalizeExec: backend?.finalizeExec?.bind(backend),
    settleWorkspace: sandbox.workspaceSync?.settle,
    ...(sandbox.placement ? { placement: true as const } : {}),
    ...(sandbox.placementNodeId ? { placementNodeId: sandbox.placementNodeId } : {}),
    ...("placementDeviceFolder" in sandbox && sandbox.placementDeviceFolder === true
      ? { placementDeviceFolder: true as const }
      : {}),
  };
}

const DEFAULT_PATH =
  process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export function buildSandboxEnv(params: {
  defaultPath?: string;
  pathPrepend?: string[];
  paramsEnv?: Record<string, string>;
  sandboxEnv?: Record<string, string>;
  containerWorkdir: string;
}): Record<string, string> {
  const env = Object.assign(
    { PATH: params.defaultPath ?? DEFAULT_PATH, HOME: params.containerWorkdir },
    params.sandboxEnv,
    params.paramsEnv,
  );
  applyPathPrepend(env, params.pathPrepend);
  return env;
}

export function coerceEnv(env?: NodeJS.ProcessEnv | Record<string, string>) {
  const record: Record<string, string> = {};
  if (!env) {
    return record;
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      record[key] = value;
    }
  }
  return record;
}

export function clampWithDefault(
  value: number | undefined,
  defaultValue: number,
  min: number,
  max: number,
) {
  if (value === undefined || Number.isNaN(value)) {
    return defaultValue;
  }
  return Math.min(Math.max(value, min), max);
}

export function readEnvInt(key: string, legacyKey?: string) {
  const raw = process.env[key] || (legacyKey ? process.env[legacyKey] : undefined);
  return parseStrictInteger(raw);
}

export function resolvePendingMaxOutputChars() {
  return clampWithDefault(
    readEnvInt("OPENCLAW_BASH_PENDING_MAX_OUTPUT_CHARS"),
    30_000,
    1_000,
    200_000,
  );
}

export function chunkString(input: string) {
  const chunks: string[] = [];
  let i = 0;
  while (i < input.length) {
    const chunk = sliceUtf16Safe(input, i, i + CHUNK_LIMIT);
    chunks.push(chunk);
    i += chunk.length;
  }
  return chunks;
}

function truncateMiddle(str: string, max: number) {
  if (str.length <= max) {
    return str;
  }
  const half = Math.floor((max - 3) / 2);
  return `${sliceUtf16Safe(str, 0, half)}...${sliceUtf16Safe(str, -half)}`;
}

export function sliceLogLines(
  text: string,
  offset?: number,
  limit?: number,
): { slice: string; totalLines: number; totalChars: number } {
  if (!text) {
    return { slice: "", totalLines: 0, totalChars: 0 };
  }
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const totalLines = lines.length;
  const totalChars = text.length;
  let start =
    typeof offset === "number" && Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  if (limit !== undefined && offset === undefined) {
    const tailCount = Math.max(0, Math.floor(limit));
    start = Math.max(totalLines - tailCount, 0);
  }
  const end =
    typeof limit === "number" && Number.isFinite(limit)
      ? start + Math.max(0, Math.floor(limit))
      : undefined;
  return { slice: lines.slice(start, end).join("\n"), totalLines, totalChars };
}

type ProcessNameSource = { title?: string; mcpTask?: true };

export function deriveSessionName(command: string, source?: ProcessNameSource): string | undefined {
  if (!source?.mcpTask && source?.title) {
    return source.title;
  }
  const tokens = tokenizeCommand(command);
  const verb = tokens[0];
  if (!verb) {
    return undefined;
  }
  let target = tokens.slice(1).find((t) => !t.startsWith("-"));
  if (!target) {
    target = tokens[1];
  }
  if (!target) {
    return verb;
  }
  const cleaned = truncateMiddle(stripQuotes(target), 48);
  return `${stripQuotes(verb)} ${cleaned}`;
}

export function formatProcessListLabel(command: string, source?: ProcessNameSource): string {
  const oneLine = command.replace(/\s+/g, " ").trim();
  const label = deriveSessionName(oneLine, source);
  return label ? truncateMiddle(label, 80) : truncateMiddle(oneLine, 120);
}

function tokenizeCommand(command: string): string[] {
  const matches = command.match(/(?:[^\s"']+|"(?:\\.|[^"\\])*"|'[^']*')+/g) ?? [];
  return matches.map((token) => stripQuotes(token)).filter(Boolean);
}
