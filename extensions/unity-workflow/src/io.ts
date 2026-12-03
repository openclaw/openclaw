import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { emptyState, type AdvanceFacts, type WorkflowState } from "./logic.js";

const INDEX_PATH = path.join(
  process.env.USERPROFILE ?? process.env.HOME ?? ".",
  ".openclaw",
  "unity-workflow-index.json",
);

export type CommandResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export async function runCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  cwd?: string,
): Promise<CommandResult> {
  return await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export function statePath(projectPath: string): string {
  return path.join(projectPath, ".openclaw", "unity-workflow.json");
}

export async function loadState(projectPath: string): Promise<WorkflowState> {
  try {
    const raw = await readFile(statePath(projectPath), "utf8");
    const parsed = JSON.parse(raw) as WorkflowState;
    if (parsed?.version !== 1 || parsed.projectPath !== projectPath) {
      return emptyState(projectPath);
    }
    return parsed;
  } catch {
    return emptyState(projectPath);
  }
}

export async function saveState(state: WorkflowState): Promise<void> {
  const file = statePath(state.projectPath);
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(state, null, 2), "utf8");
  await rename(temp, file);
}

export async function bindSession(
  sessionKey: string,
  projectPath: string,
  role: "manager" | "developer" | "qa",
): Promise<void> {
  const index = await readIndex();
  index[sessionKey] = projectPath;
  await mkdir(path.dirname(INDEX_PATH), { recursive: true });
  await writeFile(INDEX_PATH, JSON.stringify(index, null, 2), "utf8");
  const state = await loadState(projectPath);
  if (role === "manager") {
    state.managerSessionKey = sessionKey;
  } else if (role === "developer") {
    state.developerSessionKey = sessionKey;
  } else {
    state.qaSessionKey = sessionKey;
  }
  await saveState(state);
}

export async function projectForSession(
  sessionKey: string | undefined,
): Promise<string | undefined> {
  if (!sessionKey) {
    return undefined;
  }
  const index = await readIndex();
  return index[sessionKey];
}

async function readIndex(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(INDEX_PATH, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

export async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function fileMtime(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch {
    return undefined;
  }
}

export async function sha256File(file: string): Promise<string | undefined> {
  try {
    const data = await readFile(file);
    return createHash("sha256").update(data).digest("hex");
  } catch {
    return undefined;
  }
}

export function resolveInside(
  projectPath: string,
  requested: string | undefined,
): string | undefined {
  if (!requested) {
    return undefined;
  }
  const resolved = path.resolve(projectPath, requested);
  const root = path.resolve(projectPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return undefined;
  }
  return resolved;
}

export async function readEditorVersion(projectPath: string): Promise<string | undefined> {
  try {
    const text = await readFile(
      path.join(projectPath, "ProjectSettings", "ProjectVersion.txt"),
      "utf8",
    );
    return text.match(/m_EditorVersion:\s*(\S+)/)?.[1];
  } catch {
    return undefined;
  }
}

export async function gitOk(projectPath: string): Promise<boolean> {
  const result = await runCommand(
    "git",
    ["-C", projectPath, "rev-parse", "--is-inside-work-tree"],
    15_000,
  );
  return result.code === 0 && result.stdout.includes("true");
}

export async function gitHead(projectPath: string): Promise<string | undefined> {
  const result = await runCommand("git", ["-C", projectPath, "rev-parse", "HEAD"], 15_000);
  const sha = result.stdout.trim();
  return result.code === 0 && sha ? sha : undefined;
}

export async function gitDirty(projectPath: string): Promise<boolean> {
  const result = await runCommand(
    "git",
    ["-C", projectPath, "status", "--porcelain", "--", "Assets", "Packages", "ProjectSettings"],
    15_000,
  );
  return result.stdout.trim().length > 0;
}

export async function commitTimeMs(projectPath: string): Promise<number | undefined> {
  const result = await runCommand(
    "git",
    ["-C", projectPath, "show", "-s", "--format=%ct", "HEAD"],
    15_000,
  );
  const seconds = Number(result.stdout.trim());
  return Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

export async function findOnClickInvoke(projectPath: string): Promise<boolean> {
  const root = path.join(projectPath, "Assets", "Tests");
  const files = await walk(root, ".cs");
  for (const file of files) {
    const text = await readFile(file, "utf8");
    if (text.includes("onClick.Invoke")) {
      return true;
    }
  }
  return false;
}

async function walk(dir: string, extension: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full, extension)));
    } else if (entry.name.endsWith(extension)) {
      files.push(full);
    }
  }
  return files;
}

export function dataDirForExe(exePath: string): string {
  const parsed = path.parse(exePath);
  return path.join(parsed.dir, `${parsed.name}_Data`);
}

export async function collectFacts(input: {
  projectPath: string;
  expectedEditorVersion: string;
  scenePath?: string;
  scriptPath?: string;
  screenshotPath?: string;
  beforeScreenshot?: string;
  afterScreenshot?: string;
  exePath?: string;
  buildResult?: string;
  buildId?: string;
  compileErrors?: string[];
  compilationFailed?: boolean;
  testsPassed?: number;
  testsFailed?: number;
}): Promise<AdvanceFacts> {
  const scene = resolveInside(input.projectPath, input.scenePath);
  const script = resolveInside(input.projectPath, input.scriptPath);
  const screenshot = resolveInside(input.projectPath, input.screenshotPath);
  const before = resolveInside(input.projectPath, input.beforeScreenshot);
  const after = resolveInside(input.projectPath, input.afterScreenshot);
  const exe = input.exePath;
  const [
    sceneExists,
    scriptExists,
    screenshotExists,
    beforeExists,
    afterExists,
    exeExists,
    editorVersion,
    repository,
    head,
    dirty,
    commitMs,
    sceneMtime,
    shotMtime,
    beforeHash,
    afterHash,
    exeStat,
    exeHash,
  ] = await Promise.all([
    scene ? fileExists(scene) : Promise.resolve(false),
    script ? fileExists(script) : Promise.resolve(false),
    screenshot ? fileExists(screenshot) : Promise.resolve(false),
    before ? fileExists(before) : Promise.resolve(false),
    after ? fileExists(after) : Promise.resolve(false),
    exe ? fileExists(exe) : Promise.resolve(false),
    readEditorVersion(input.projectPath),
    gitOk(input.projectPath),
    gitHead(input.projectPath),
    gitDirty(input.projectPath),
    commitTimeMs(input.projectPath),
    scene ? fileMtime(scene) : Promise.resolve(undefined),
    screenshot ? fileMtime(screenshot) : Promise.resolve(undefined),
    before ? sha256File(before) : Promise.resolve(undefined),
    after ? sha256File(after) : Promise.resolve(undefined),
    exe ? stat(exe).catch(() => undefined) : Promise.resolve(undefined),
    exe ? sha256File(exe) : Promise.resolve(undefined),
  ]);
  const dataExists = exe ? await fileExists(dataDirForExe(exe)) : false;
  const beforeMtime = before ? await fileMtime(before) : undefined;
  const afterMtime = after ? await fileMtime(after) : undefined;
  const exeMtime = exeStat?.mtimeMs;
  return {
    projectExists: await fileExists(input.projectPath),
    editorVersion,
    expectedEditorVersion: input.expectedEditorVersion,
    gitOk: repository,
    sceneExists,
    scriptExists,
    compilationFailed: input.compilationFailed === true,
    compileErrors: input.compileErrors ?? [],
    testsPassed: input.testsPassed ?? 0,
    testsFailed: input.testsFailed ?? 0,
    screenshotExists,
    screenshotNewerThanScene:
      screenshotExists &&
      sceneMtime !== undefined &&
      shotMtime !== undefined &&
      shotMtime >= sceneMtime,
    playModeInvokesOnClick: await findOnClickInvoke(input.projectPath),
    headSha: head,
    worktreeDirty: dirty,
    exeExists,
    dataExists,
    exeSize: exeStat?.size ?? 0,
    exeNewerThanCommit: exeMtime !== undefined && commitMs !== undefined && exeMtime >= commitMs,
    exeSha256: exeHash,
    buildResult: input.buildResult,
    buildId: input.buildId,
    beforeExists,
    afterExists,
    screenshotsDiffer: Boolean(beforeHash && afterHash && beforeHash !== afterHash),
    screenshotsNewerThanExe:
      exeMtime !== undefined &&
      beforeMtime !== undefined &&
      afterMtime !== undefined &&
      beforeMtime >= exeMtime &&
      afterMtime >= exeMtime,
  };
}

export function projectPathFromText(text: string): string | undefined {
  const match = text.match(/[A-Za-z]:\\(?:[^\\\s"]+\\)*[^\\\s"]+/);
  if (!match) {
    return undefined;
  }
  return path.normalize(match[0].replace(/[),.;]+$/, ""));
}

export function roleForAgent(
  agentId: string | undefined,
): "manager" | "developer" | "qa" | undefined {
  if (agentId === "main") {
    return "manager";
  }
  if (agentId === "developer" || agentId === "qa") {
    return agentId;
  }
  return undefined;
}
