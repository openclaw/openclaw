import { writeFile } from "node:fs/promises";
import path from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  fileExists,
  fileMtime,
  projectForSession,
  projectPathFromText,
  runCommand,
  statePath,
} from "./io.js";
import { normalizeAssetPath, type WorkflowState } from "./logic.js";

const PROJECTS_ROOT = path.resolve("D:\\Projects");
type Api = Parameters<Parameters<typeof definePluginEntry>[0]["register"]>[0];

export async function wakeFor(
  api: Api,
  state: WorkflowState,
  target: "developer" | "qa" | "manager",
  reason: string,
): Promise<void> {
  const preferred =
    target === "developer"
      ? state.developerSessionKey
      : target === "qa"
        ? state.qaSessionKey
        : state.managerSessionKey;
  const sessionKey = preferred ?? state.managerSessionKey;
  const direct =
    target === "developer"
      ? `QA failed ${state.projectPath}. ${reason} Fix the game, commit, run unity_build_windows, and workflow_advance from the current stage. Do not recreate the project.`
      : target === "qa"
        ? `Build verified for ${state.projectPath} at ${state.buildPath ?? "the recorded exe"} sha ${state.commitSha ?? "unknown"} hash ${state.exeSha256 ?? "unknown"}. Test this exe with a real click and call workflow_advance QA_PASSED.`
        : reason;
  const message =
    preferred || target === "manager"
      ? direct
      : `No ${target} session is bound. Spawn agentId "${target}" for ${state.projectPath}. ${direct}`;
  await wake(api, sessionKey, message);
}

export async function wake(
  api: Api,
  sessionKey: string | undefined,
  message: string,
): Promise<void> {
  if (!sessionKey) {
    api.logger.warn("unity-workflow could not wake a session because no session key is bound.");
    return;
  }
  const agentId = sessionKey.match(/^agent:([^:]+):/)?.[1];
  try {
    const scheduled = await api.session.workflow.scheduleSessionTurn({
      sessionKey,
      message,
      delayMs: 1000,
      deleteAfterRun: true,
      ...(agentId ? { agentId } : {}),
    });
    if (scheduled) {
      return;
    }
  } catch (error) {
    api.logger.warn(
      `unity-workflow schedule failed: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
  try {
    api.runtime.system.enqueueSystemEvent(message, { sessionKey, ...(agentId ? { agentId } : {}) });
  } catch (error) {
    api.logger.warn(
      `unity-workflow wake failed: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
}

export async function unity(projectPath: string, args: string[], timeoutMs: number) {
  return await runCommand(
    "unity",
    ["--non-interactive", "command", "--project-path", projectPath, ...args],
    timeoutMs,
  );
}

export async function resolveProject(
  toolName: string,
  params: Record<string, unknown>,
  command: string,
  sessionKey: string | undefined,
): Promise<string | undefined> {
  const direct = stringValue(params.projectPath) ?? stringValue(nested(params, "projectPath"));
  if (direct) {
    return path.resolve(direct);
  }
  const fromCommand =
    command.match(/--project-path\s+"([^"]+)"/i)?.[1] ??
    command.match(/--project-path\s+(\S+)/i)?.[1];
  if (fromCommand) {
    return path.resolve(fromCommand);
  }
  const fromOutput = stringValue(params.outputDir);
  const name = stringValue(params.name);
  if (fromOutput && name) {
    return path.join(path.resolve(fromOutput), name);
  }
  const spawned = spawnOf(toolName, params);
  if (spawned?.task) {
    const found = projectPathFromText(spawned.task);
    if (found) {
      return found;
    }
  }
  return await projectForSession(sessionKey);
}

export function spawnOf(
  toolName: string,
  params: Record<string, unknown>,
): { agentId?: string; task?: string } | undefined {
  if (toolName === "sessions_spawn") {
    return {
      agentId: stringValue(params.agentId),
      task: stringValue(params.task) ?? stringValue(params.message),
    };
  }
  if (toolName !== "dispatch_action") {
    return undefined;
  }
  const id = stringValue(params.id) ?? "";
  if (!id.endsWith("sessions_spawn")) {
    return undefined;
  }
  const args = recordValue(params.args) ?? recordValue(params.arguments) ?? {};
  return {
    agentId: stringValue(args.agentId),
    task: stringValue(args.task) ?? stringValue(args.message),
  };
}

export function commandOf(toolName: string, params: Record<string, unknown>): string {
  if (toolName === "exec") {
    return stringValue(params.command) ?? "";
  }
  return `${toolName} ${JSON.stringify(params)}`;
}

export async function mtimesFor(state: WorkflowState): Promise<Record<string, number | undefined>> {
  const mtimes: Record<string, number | undefined> = {};
  for (const failure of state.failures) {
    if (!failure.file) {
      continue;
    }
    const normalized = normalizeAssetPath(failure.file);
    const mtime = await fileMtime(path.join(state.projectPath, normalized));
    mtimes[failure.file] = mtime;
    mtimes[normalized] = mtime;
  }
  return mtimes;
}

export async function enclosingUnityProject(directory: string): Promise<string | undefined> {
  let current = path.resolve(directory);
  while (underProjects(current) && current !== PROJECTS_ROOT) {
    if (await fileExists(path.join(current, "ProjectSettings", "ProjectVersion.txt"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
  return undefined;
}

export function shellCommand(
  toolName: string,
  params: Record<string, unknown>,
): string | undefined {
  if (toolName === "exec") {
    return stringValue(params.command);
  }
  if (toolName !== "dispatch_action") {
    return undefined;
  }
  const id = stringValue(params.id) ?? "";
  if (id !== "exec" && !id.endsWith(":exec") && !id.endsWith("/exec")) {
    return undefined;
  }
  const args = recordValue(params.args) ?? recordValue(params.arguments) ?? {};
  return stringValue(args.command);
}

export async function ensureIgnore(projectPath: string): Promise<void> {
  const file = path.join(projectPath, ".gitignore");
  const marker = ".openclaw/";
  if (!(await fileExists(file))) {
    await writeFile(
      file,
      `${marker}\n[Ll]ibrary/\n[Tt]emp/\n[Oo]bj/\n[Bb]uild/\n[Bb]uilds/\n[Ll]ogs/\n`,
      "utf8",
    );
    return;
  }
  const text = await import("node:fs/promises").then((fs) => fs.readFile(file, "utf8"));
  if (!text.includes(marker)) {
    await writeFile(file, `${text.trimEnd()}\n${marker}\n`, "utf8");
  }
}

export function parseCompile(text: string): { failed: boolean; errors: string[] } {
  const errors = [...text.matchAll(/error CS\d+[^\n"]+/g)].map((match) => match[0]);
  if (!/compilationFailed/.test(text)) {
    return {
      failed: true,
      errors:
        errors.length > 0 ? errors : [trim(text).slice(0, 500) || "recompile status unavailable"],
    };
  }
  const failedFlag = /compilationFailed:\s*true|"compilationFailed"\s*:\s*true/.test(text);
  return { failed: failedFlag || errors.length > 0, errors };
}

export function parseTests(text: string): { passed: number; failed: number } {
  const passed = Number(
    text.match(/"passed"\s*:\s*(\d+)/)?.[1] ?? text.match(/\bpassed="(\d+)"/)?.[1] ?? 0,
  );
  const failed = Number(
    text.match(/"failed"\s*:\s*(\d+)/)?.[1] ?? text.match(/\bfailed="(\d+)"/)?.[1] ?? 0,
  );
  return { passed, failed };
}

export function parseBuild(text: string): { result?: string; id?: string } {
  const raw =
    text.match(/\bresult:\s*([A-Za-z]+)/)?.[1] ?? text.match(/"result"\s*:\s*"([A-Za-z]+)"/)?.[1];
  return {
    result: raw === "Success" ? "Succeeded" : raw,
    id: text.match(/\bbuildId:\s*(\S+)/)?.[1] ?? text.match(/"buildId"\s*:\s*"([^"]+)"/)?.[1],
  };
}

export function publicState(state: WorkflowState) {
  return {
    stage: state.stage,
    compileVerified: state.compileVerified,
    buildVerified: state.buildVerified,
    qaVerified: state.qaVerified,
    commitSha: state.commitSha ?? null,
    exeSha256: state.exeSha256 ?? null,
    buildPath: state.buildPath ?? null,
    lastError: state.lastError ?? null,
  };
}

export function textOf(result: unknown): string {
  if (typeof result === "string") {
    return result;
  }
  if (!result || typeof result !== "object") {
    return "";
  }
  try {
    return JSON.stringify(result).slice(0, 12_000);
  } catch {
    return "";
  }
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function nested(params: Record<string, unknown>, key: string): unknown {
  return recordValue(params.args)?.[key] ?? recordValue(params.arguments)?.[key];
}

export function underProjects(value: string): boolean {
  const resolved = path.resolve(value);
  return resolved === PROJECTS_ROOT || resolved.startsWith(`${PROJECTS_ROOT}${path.sep}`);
}

export async function canPersist(projectPath: string): Promise<boolean> {
  if (!underProjects(projectPath)) {
    return false;
  }
  if (await fileExists(path.join(projectPath, "ProjectSettings", "ProjectVersion.txt"))) {
    return true;
  }
  return await fileExists(statePath(projectPath));
}

export function jsonResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload,
  };
}

export function trim(value: string): string {
  return value.trim().slice(0, 4000);
}
