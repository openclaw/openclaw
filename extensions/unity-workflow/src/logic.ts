export const STAGES = [
  "PROJECT_READY",
  "IMPLEMENTED",
  "COMPILED",
  "EDITOR_VERIFIED",
  "COMMITTED",
  "BUILD_VERIFIED",
  "QA_PASSED",
] as const;

export type Stage = (typeof STAGES)[number];

export const LOOP_LIMIT = 5;

export type FailureRecord = {
  fingerprint: string;
  code: string;
  file?: string;
  count: number;
  command?: string;
  fileMtimeMs?: number;
};

export type WorkflowState = {
  version: 1;
  projectPath: string;
  stage: Stage | "NEW" | "BLOCKED";
  previousStage?: Stage | "NEW";
  blockedReason?: string;
  commitSha?: string;
  buildId?: string;
  buildPath?: string;
  exeSha256?: string;
  compileVerified: boolean;
  buildVerified: boolean;
  qaVerified: boolean;
  qaFailed: boolean;
  lastError?: string;
  failedFile?: string;
  consecutiveFailures: number;
  failures: FailureRecord[];
  blockedFingerprints: string[];
  managerSessionKey?: string;
  developerSessionKey?: string;
  developerSpawned?: boolean;
  qaSessionKey?: string;
  updatedAt: string;
};

export type ObservedFailure = {
  toolName: string;
  code: string;
  file?: string;
  command?: string;
};

export type AdvanceRequest = {
  stage: Stage;
  scenePath?: string;
  scriptPath?: string;
  screenshotPath?: string;
  beforeScreenshot?: string;
  afterScreenshot?: string;
  scoreBefore?: number;
  scoreAfter?: number;
  passed?: boolean;
  defect?: string;
};

export type AdvanceFacts = {
  projectExists: boolean;
  editorVersion?: string;
  expectedEditorVersion: string;
  gitOk: boolean;
  sceneExists: boolean;
  scriptExists: boolean;
  compilationFailed: boolean;
  compileErrors: string[];
  testsPassed: number;
  testsFailed: number;
  screenshotExists: boolean;
  screenshotNewerThanScene: boolean;
  playModeInvokesOnClick: boolean;
  headSha?: string;
  worktreeDirty: boolean;
  exeExists: boolean;
  dataExists: boolean;
  exeSize: number;
  exeNewerThanCommit: boolean;
  exeSha256?: string;
  buildResult?: string;
  buildId?: string;
  beforeExists: boolean;
  afterExists: boolean;
  screenshotsDiffer: boolean;
  screenshotsNewerThanExe: boolean;
};

const ERROR_RULES: Array<{ code: string; re: RegExp }> = [
  { code: "CS0246", re: /CS0246/ },
  { code: "CS0117", re: /CS0117/ },
  { code: "CS0103", re: /CS0103/ },
  { code: "CS8803", re: /CS8803/ },
  { code: "COMPUTER_STALE_OBSERVATION", re: /COMPUTER_STALE_OBSERVATION/ },
  { code: "INVALID_COMMAND_ARGS", re: /INVALID_COMMAND_ARGS/ },
  { code: "STATUS_BLOCKED_BY_DIALOG_SAFE_MODE", re: /Enter Safe Mode|SAFE_MODE/ },
  { code: "SAVE_SCENE_DIALOG", re: /Save Scene/i },
  { code: "BUILD_FAILED", re: /result:\s*Failed|"result"\s*:\s*"Failed"/ },
  { code: "BUILD_UNKNOWN", re: /result:\s*Unknown|"result"\s*:\s*"Unknown"|NoTarget/ },
];

export function emptyState(projectPath: string): WorkflowState {
  return {
    version: 1,
    projectPath,
    stage: "NEW",
    compileVerified: false,
    buildVerified: false,
    qaVerified: false,
    qaFailed: false,
    consecutiveFailures: 0,
    failures: [],
    blockedFingerprints: [],
    updatedAt: new Date().toISOString(),
  };
}

export function normalizeAssetPath(file: string): string {
  return file.replaceAll("\\", "/").replaceAll(/\/+/g, "/");
}

export function observeFailure(
  toolName: string,
  text: string,
  command?: string,
): ObservedFailure | null {
  const rule = ERROR_RULES.find((item) => item.re.test(text));
  if (!rule) {
    return null;
  }
  const fileMatch = text.match(/Assets[\\/][A-Za-z0-9_./\\-]+\.cs/);
  return {
    toolName,
    code: rule.code,
    file: fileMatch?.[0] ? normalizeAssetPath(fileMatch[0]) : undefined,
    command,
  };
}

export function immediateBlockReason(command: string): string | null {
  const normalized = command.toLowerCase();
  if (normalized.includes("script eval") && !normalized.includes("--file")) {
    return "Inline script eval is blocked. Use unity_execute_script so the C# is passed through a file.";
  }
  if (/(^|\s)-batchmode(\s|$)/i.test(command)) {
    return "The unity CLI does not accept -batchmode. Use Pipeline commands, not Unity.exe flags.";
  }
  if (/projects\s+create/i.test(command)) {
    return "Create a project only with unity_create_project. outputDir must be the parent directory, normally D:\\Projects.";
  }
  return null;
}

export function fingerprintOf(failure: ObservedFailure): string {
  return `${failure.toolName}|${failure.code}|${failure.file ?? ""}`;
}

export function noteFailure(
  state: WorkflowState,
  failure: ObservedFailure,
  fileMtimeMs?: number,
): { state: WorkflowState; blocked: boolean } {
  const fingerprint = fingerprintOf(failure);
  const next: WorkflowState = {
    ...state,
    failures: state.failures.map((item) => ({ ...item })),
    blockedFingerprints: [...state.blockedFingerprints],
    updatedAt: new Date().toISOString(),
  };
  let record = next.failures.find((item) => item.fingerprint === fingerprint);
  if (!record) {
    record = {
      fingerprint,
      code: failure.code,
      file: failure.file,
      count: 0,
      command: failure.command,
    };
    next.failures.push(record);
  }
  record.count += 1;
  record.command = failure.command ?? record.command;
  record.file = failure.file ?? record.file;
  if (fileMtimeMs !== undefined) {
    record.fileMtimeMs = fileMtimeMs;
  }
  next.consecutiveFailures = record.count;
  next.lastError = failure.code;
  next.failedFile = record.file;
  if (record.count < LOOP_LIMIT || next.blockedFingerprints.includes(fingerprint)) {
    return { state: next, blocked: false };
  }
  next.blockedFingerprints.push(fingerprint);
  next.previousStage = next.stage === "BLOCKED" ? next.previousStage : stageOrNew(next.stage);
  next.stage = "BLOCKED";
  next.blockedReason = `Blocked ${failure.code}${record.file ? ` in ${record.file}` : ""} after ${LOOP_LIMIT} identical failures.`;
  return { state: next, blocked: true };
}

function stageOrNew(stage: WorkflowState["stage"]): Stage | "NEW" {
  return stage === "BLOCKED" ? "NEW" : stage;
}

export function clearFixedBlocks(
  state: WorkflowState,
  mtimes: Record<string, number | undefined>,
): WorkflowState {
  const stillBlocked = state.blockedFingerprints.filter((fingerprint) => {
    const record = state.failures.find((item) => item.fingerprint === fingerprint);
    if (!record?.file || record.fileMtimeMs === undefined) {
      return true;
    }
    const current = mtimes[record.file];
    return current === undefined || current <= record.fileMtimeMs;
  });
  if (stillBlocked.length === state.blockedFingerprints.length) {
    return state;
  }
  const removed = new Set(state.blockedFingerprints.filter((item) => !stillBlocked.includes(item)));
  return {
    ...state,
    blockedFingerprints: stillBlocked,
    failures: state.failures.map((item) =>
      removed.has(item.fingerprint) ? { ...item, count: 0 } : item,
    ),
    stage: stillBlocked.length === 0 ? (state.previousStage ?? "NEW") : "BLOCKED",
    blockedReason: stillBlocked.length === 0 ? undefined : state.blockedReason,
    updatedAt: new Date().toISOString(),
  };
}

export function repeatBlockReason(
  state: WorkflowState,
  toolName: string,
  command = "",
): string | null {
  const normalized = command.toLowerCase();
  for (const fingerprint of state.blockedFingerprints) {
    const record = state.failures.find((item) => item.fingerprint === fingerprint);
    if (!record) {
      continue;
    }
    const mentionsFile = record.file ? normalized.includes(record.file.toLowerCase()) : false;
    const inlineEval =
      record.code === "INVALID_COMMAND_ARGS" &&
      toolName === "exec" &&
      normalized.includes("script eval") &&
      !normalized.includes("--file");
    const compiler = /^CS\d+/.test(record.code);
    const compileRelated =
      compiler &&
      (toolName === "unity_build_windows" ||
        normalized.includes("build run") ||
        normalized.includes("script recompile") ||
        normalized.includes("test run") ||
        mentionsFile);
    const buildAgain =
      (record.code === "BUILD_FAILED" || record.code === "BUILD_UNKNOWN") &&
      (toolName === "unity_build_windows" || normalized.includes("build run"));
    const sameCommand =
      record.command !== undefined &&
      normalizeCommand(record.command) === normalizeCommand(command) &&
      command.length > 0;
    if (mentionsFile || inlineEval || compileRelated || buildAgain || sameCommand) {
      return (
        state.blockedReason ??
        `Repeated ${record.code} is blocked. Change the approach before retrying.`
      );
    }
  }
  return null;
}

function normalizeCommand(command: string): string {
  return command.toLowerCase().replace(/\s+/g, " ").trim();
}

export function spawnBlockReason(
  agentId: string | undefined,
  stage: WorkflowState["stage"] | undefined,
  developerAlreadySpawned = false,
): string | null {
  if (!agentId?.trim()) {
    return "sessions_spawn requires agentId set to developer or qa.";
  }
  if (agentId === "developer" && developerAlreadySpawned) {
    return "A developer is already bound to this project. Continue that session instead of spawning another.";
  }
  if (agentId === "qa" && stage !== "BUILD_VERIFIED") {
    return "QA can start only after workflow_advance confirms BUILD_VERIFIED.";
  }
  return null;
}

export function advance(
  state: WorkflowState,
  request: AdvanceRequest,
  facts: AdvanceFacts,
): { ok: boolean; state: WorkflowState; reason: string; wake?: "developer" | "qa" | "manager" } {
  if (state.stage === "BLOCKED") {
    return {
      ok: false,
      state,
      reason:
        state.blockedReason ?? "The repeated failure is blocked until the failing file changes.",
    };
  }
  if (request.stage === "QA_PASSED" && request.passed === false) {
    if (state.stage !== "BUILD_VERIFIED" && state.stage !== "QA_PASSED") {
      return { ok: false, state, reason: "QA can fail a stage only after BUILD_VERIFIED." };
    }
    const defect = request.defect?.trim();
    if (!defect) {
      return { ok: false, state, reason: "QA FAIL requires a defect description." };
    }
    const next = touch({
      ...state,
      stage: "IMPLEMENTED",
      compileVerified: false,
      buildVerified: false,
      qaVerified: false,
      qaFailed: true,
      exeSha256: undefined,
      buildId: undefined,
      buildPath: undefined,
      lastError: defect,
    });
    return {
      ok: true,
      state: next,
      reason: `QA failed. Returned to IMPLEMENTED. Defect: ${defect}`,
      wake: "developer",
    };
  }

  const expected = nextStage(state.stage);
  if (request.stage !== expected) {
    return {
      ok: false,
      state,
      reason: `Cannot enter ${request.stage} from ${state.stage}. The next stage is ${expected}.`,
    };
  }
  const reason = reject(request, facts, state);
  if (reason) {
    return { ok: false, state, reason };
  }
  const next = apply(state, request, facts);
  return {
    ok: true,
    state: next,
    reason: `${request.stage} verified.`,
    wake: request.stage === "BUILD_VERIFIED" && state.qaFailed ? "qa" : undefined,
  };
}

function nextStage(stage: WorkflowState["stage"]): Stage {
  if (stage === "NEW" || stage === "BLOCKED") {
    return "PROJECT_READY";
  }
  const index = STAGES.indexOf(stage);
  return STAGES[Math.min(index + 1, STAGES.length - 1)] ?? "PROJECT_READY";
}

function reject(request: AdvanceRequest, facts: AdvanceFacts, state: WorkflowState): string | null {
  if (!facts.projectExists) {
    return "Project directory does not exist.";
  }
  switch (request.stage) {
    case "PROJECT_READY":
      if (!facts.gitOk) {
        return "git rev-parse failed. Initialize a local repository before PROJECT_READY.";
      }
      if (facts.editorVersion !== facts.expectedEditorVersion) {
        return `Editor version is ${facts.editorVersion ?? "missing"}, expected ${facts.expectedEditorVersion}.`;
      }
      return null;
    case "IMPLEMENTED":
      if (!facts.sceneExists || !facts.scriptExists) {
        return "IMPLEMENTED requires an existing scene file and gameplay script.";
      }
      return null;
    case "COMPILED":
      if (facts.compilationFailed || facts.compileErrors.length > 0) {
        return `Compilation failed: ${facts.compileErrors.join("; ") || "compiler reported errors"}`;
      }
      return null;
    case "EDITOR_VERIFIED":
      if (facts.playModeInvokesOnClick) {
        return "PlayMode evidence still calls onClick.Invoke. That does not verify a pointer click.";
      }
      if (facts.testsPassed < 1 || facts.testsFailed !== 0) {
        return `PlayMode tests are not green (passed=${facts.testsPassed}, failed=${facts.testsFailed}).`;
      }
      if (!facts.screenshotExists || !facts.screenshotNewerThanScene) {
        return "A game_view screenshot newer than the scene is required.";
      }
      return null;
    case "COMMITTED":
      if (!facts.headSha) {
        return "No git HEAD.";
      }
      if (facts.worktreeDirty) {
        return "Source files are still dirty. Commit the scene and scripts first.";
      }
      return null;
    case "BUILD_VERIFIED":
      if (facts.buildResult !== "Succeeded") {
        return `Build result is ${facts.buildResult ?? "missing"}, not Succeeded.`;
      }
      if (!facts.exeExists || facts.exeSize <= 0 || !facts.dataExists) {
        return "Windows build requires a non-empty exe and its _Data directory.";
      }
      if (!facts.exeNewerThanCommit || !facts.exeSha256) {
        return "The exe is older than the committed SHA or has no hash.";
      }
      if (facts.headSha !== state.commitSha) {
        return "HEAD moved after COMMITTED. Commit again before building.";
      }
      return null;
    case "QA_PASSED":
      if (request.passed !== true) {
        return "QA_PASSED requires passed=true, or passed=false with a defect.";
      }
      if (!facts.exeSha256 || facts.exeSha256 !== state.exeSha256) {
        return "The exe hash does not match the verified build.";
      }
      if (facts.headSha !== state.commitSha) {
        return "HEAD does not match the verified build SHA.";
      }
      if (
        request.scoreBefore === undefined ||
        request.scoreAfter === undefined ||
        request.scoreAfter !== request.scoreBefore + 1
      ) {
        return "QA must report a score that increases by 1 on the real click.";
      }
      if (
        !facts.beforeExists ||
        !facts.afterExists ||
        !facts.screenshotsDiffer ||
        !facts.screenshotsNewerThanExe
      ) {
        return "QA requires two different screenshots taken after this exe was built.";
      }
      return null;
    default:
      return `Unknown stage ${request.stage}.`;
  }
}

function apply(state: WorkflowState, request: AdvanceRequest, facts: AdvanceFacts): WorkflowState {
  const next = touch({
    ...state,
    qaFailed: request.stage === "BUILD_VERIFIED" ? false : state.qaFailed,
  });
  next.stage = request.stage;
  if (request.stage === "COMPILED") {
    next.compileVerified = true;
  }
  if (request.stage === "COMMITTED" && facts.headSha) {
    next.commitSha = facts.headSha;
    next.buildVerified = false;
  }
  if (request.stage === "BUILD_VERIFIED") {
    next.buildVerified = true;
    next.buildId = facts.buildId;
    next.buildPath = state.buildPath;
    next.exeSha256 = facts.exeSha256;
  }
  if (request.stage === "QA_PASSED") {
    next.qaVerified = true;
    next.qaFailed = false;
  }
  return next;
}

function touch(state: WorkflowState): WorkflowState {
  return { ...state, updatedAt: new Date().toISOString() };
}

export function stateSummary(state: WorkflowState | undefined): string {
  if (!state) {
    return [
      "Unity workflow: no project is bound yet.",
      "Close a stage only with workflow_advance after the files exist.",
      "Use unity_create_project, unity_execute_script, and unity_build_windows.",
      "Do not treat a compaction summary as a successful build.",
    ].join("\n");
  }
  return [
    "Unity workflow state (authoritative; ignore conflicting summaries):",
    `project: ${state.projectPath}`,
    `stage: ${state.stage}`,
    `compileVerified: ${state.compileVerified}`,
    `buildVerified: ${state.buildVerified}`,
    `qaVerified: ${state.qaVerified}`,
    `commitSha: ${state.commitSha ?? "none"}`,
    `exeSha256: ${state.exeSha256 ?? "none"}`,
    `buildPath: ${state.buildPath ?? "none"}`,
    `lastError: ${state.lastError ?? "none"}`,
    `failedFile: ${state.failedFile ?? "none"}`,
    `consecutiveFailures: ${state.consecutiveFailures}`,
    state.blockedReason ? `blocked: ${state.blockedReason}` : "blocked: no",
    "A missing exe means the build did not succeed.",
  ].join("\n");
}
