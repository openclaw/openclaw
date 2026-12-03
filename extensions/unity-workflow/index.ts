import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { Type } from "typebox";
import { readUnityDesktop, stopUnityProcesses } from "./src/desktop-win.js";
import { decideUnityDesktop, unityWaitExhaustedNote } from "./src/desktop.js";
import {
  bindSession,
  collectFacts,
  dataDirForExe,
  fileExists,
  fileMtime,
  gitOk,
  loadState,
  projectForSession,
  roleForAgent,
  runCommand,
  saveState,
} from "./src/io.js";
import {
  advance,
  clearFixedBlocks,
  immediateBlockReason,
  noteFailure,
  observeFailure,
  repeatBlockReason,
  spawnBlockReason,
  stateSummary,
  type WorkflowState,
} from "./src/logic.js";
import {
  canPersist,
  commandOf,
  enclosingUnityProject,
  ensureIgnore,
  jsonResult,
  mtimesFor,
  numberValue,
  parseBuild,
  parseCompile,
  parseTests,
  publicState,
  resolveProject,
  shellCommand,
  spawnOf,
  stringValue,
  textOf,
  trim,
  underProjects,
  unity,
  wakeFor,
} from "./src/support.js";

const DEFAULT_EDITOR = "6000.6.7f1";
type Api = Parameters<Parameters<typeof definePluginEntry>[0]["register"]>[0];

export default definePluginEntry({
  id: "unity-workflow",
  name: "Unity Workflow",
  description:
    "Checks Unity game stages from files and CLI output, and stops repeated tool failures.",
  register(api) {
    const editorVersion = stringValue(api.pluginConfig?.editorVersion) ?? DEFAULT_EDITOR;
    api.registerTool(workflowAdvanceTool(api, editorVersion), { name: "workflow_advance" });
    api.registerTool(createProjectTool(editorVersion), { name: "unity_create_project" });
    api.registerTool(executeScriptTool(), { name: "unity_execute_script" });
    api.registerTool(buildWindowsTool(), { name: "unity_build_windows" });

    api.on("before_prompt_build", async (event, ctx) => {
      const projectPath = await projectForSession(ctx.sessionKey);
      const state = projectPath ? await loadState(projectPath) : undefined;
      const note = unityWaitExhaustedNote(
        `${event.prompt ?? ""}\n${event.currentUserMessage ?? ""}`,
      );
      return { prependContext: [stateSummary(state), note].filter(Boolean).join("\n\n") };
    });

    api.on("before_tool_call", async (event, ctx) => {
      try {
        const command = commandOf(event.toolName, event.params);
        const shell = shellCommand(event.toolName, event.params);
        if (shell) {
          const immediate = immediateBlockReason(shell);
          if (immediate) {
            return { block: true, blockReason: immediate };
          }
        }
        let desktopParams: Record<string, unknown> | undefined;
        if (shell && process.platform === "win32") {
          const decision = await decideUnityDesktop({
            command: shell,
            toolName: event.toolName,
            params: event.params,
            readDesktop: readUnityDesktop,
            listNodes: async () => (await api.runtime.nodes.list({ connected: true })).nodes,
            stopOffscreen: stopUnityProcesses,
          });
          if (decision.blockReason) {
            return { block: true, blockReason: decision.blockReason };
          }
          desktopParams = decision.params;
        }
        const allow = () => (desktopParams ? { params: desktopParams } : undefined);
        const located = await resolveProject(event.toolName, event.params, command, ctx.sessionKey);
        const projectPath = located && (await canPersist(located)) ? located : undefined;
        if (projectPath && ctx.sessionKey) {
          const role = roleForAgent(ctx.agentId);
          if (role) {
            await bindSession(ctx.sessionKey, projectPath, role);
          }
        }
        const spawn = spawnOf(event.toolName, event.params);
        if (spawn) {
          const stateForSpawn = projectPath ? await loadState(projectPath) : undefined;
          const reason = spawnBlockReason(
            spawn.agentId,
            stateForSpawn?.stage,
            Boolean(stateForSpawn?.developerSessionKey || stateForSpawn?.developerSpawned),
          );
          if (reason) {
            return { block: true, blockReason: reason };
          }
        }
        if (!projectPath) {
          return allow();
        }
        let state = await loadState(projectPath);
        state = clearFixedBlocks(state, await mtimesFor(state));
        await saveState(state);
        if (shell && /build\s+run/i.test(shell) && !state.compileVerified) {
          return {
            block: true,
            blockReason: "Build is blocked until workflow_advance confirms COMPILED.",
          };
        }
        const repeat = repeatBlockReason(state, shell ? "exec" : event.toolName, shell ?? command);
        if (repeat) {
          return { block: true, blockReason: repeat };
        }
        return allow();
      } catch (error) {
        api.logger.warn(
          `unity-workflow before_tool_call: ${error instanceof Error ? error.message : "unknown"}`,
        );
      }
      return;
    });

    api.on("after_tool_call", async (event, ctx) => {
      if (event.toolName === "unity_create_project" && ctx.sessionKey) {
        const outputDir = stringValue(event.params.outputDir);
        const name = stringValue(event.params.name);
        if (outputDir && name) {
          const created = path.join(path.resolve(outputDir), name);
          const role = roleForAgent(ctx.agentId);
          if (role && (await canPersist(created))) {
            await bindSession(ctx.sessionKey, created, role);
          }
        }
      }
      const command = commandOf(event.toolName, event.params);
      const located = await resolveProject(event.toolName, event.params, command, ctx.sessionKey);
      const projectPath = located && (await canPersist(located)) ? located : undefined;
      if (!projectPath || event.toolName === "workflow_advance") {
        return;
      }
      const text = `${textOf(event.result)}\n${event.error ?? ""}`;
      const spawn = spawnOf(event.toolName, event.params);
      if (spawn?.agentId === "developer" && text.includes("agent:developer:")) {
        const state = await loadState(projectPath);
        state.developerSpawned = true;
        await saveState(state);
      }
      const failure = observeFailure(event.toolName, text, command);
      if (!failure) {
        return;
      }
      const file = failure.file ? path.join(projectPath, failure.file) : undefined;
      const noted = noteFailure(
        await loadState(projectPath),
        failure,
        file ? await fileMtime(file) : undefined,
      );
      await saveState(noted.state);
      if (noted.blocked) {
        await wake(
          api,
          noted.state.managerSessionKey,
          noted.state.blockedReason ?? "A repeated Unity failure was blocked.",
        );
      }
    });
  },
});

function workflowAdvanceTool(api: Api, editorVersion: string) {
  return {
    name: "workflow_advance",
    label: "Workflow advance",
    description:
      "Advance one Unity workflow stage only after files and CLI output prove it. This is the only way to record PROJECT_READY, IMPLEMENTED, COMPILED, EDITOR_VERIFIED, COMMITTED, BUILD_VERIFIED, or QA_PASSED. A written claim of success is ignored.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        stage: Type.Union([
          Type.Literal("PROJECT_READY"),
          Type.Literal("IMPLEMENTED"),
          Type.Literal("COMPILED"),
          Type.Literal("EDITOR_VERIFIED"),
          Type.Literal("COMMITTED"),
          Type.Literal("BUILD_VERIFIED"),
          Type.Literal("QA_PASSED"),
        ]),
        scenePath: Type.Optional(Type.String()),
        scriptPath: Type.Optional(Type.String()),
        screenshotPath: Type.Optional(Type.String()),
        beforeScreenshot: Type.Optional(Type.String()),
        afterScreenshot: Type.Optional(Type.String()),
        scoreBefore: Type.Optional(Type.Number()),
        scoreAfter: Type.Optional(Type.Number()),
        passed: Type.Optional(Type.Boolean()),
        defect: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "projectPath must stay under D:\\Projects." });
      }
      const stage = stringValue(params.stage);
      if (!stage) {
        return jsonResult({ ok: false, reason: "stage is required" });
      }
      const state = await loadState(projectPath);
      const compile =
        stage === "COMPILED"
          ? parseCompile((await unity(projectPath, ["script", "recompile_status"], 60_000)).stdout)
          : undefined;
      const tests =
        stage === "EDITOR_VERIFIED"
          ? parseTests((await unity(projectPath, ["test", "status"], 60_000)).stdout)
          : undefined;
      const build =
        stage === "BUILD_VERIFIED"
          ? parseBuild((await unity(projectPath, ["build", "status"], 60_000)).stdout)
          : undefined;
      const facts = await collectFacts({
        projectPath,
        expectedEditorVersion: editorVersion,
        scenePath: stringValue(params.scenePath),
        scriptPath: stringValue(params.scriptPath),
        screenshotPath: stringValue(params.screenshotPath),
        beforeScreenshot: stringValue(params.beforeScreenshot),
        afterScreenshot: stringValue(params.afterScreenshot),
        exePath: state.buildPath,
        buildResult: build?.result,
        buildId: build?.id ?? state.buildId,
        compilationFailed: compile?.failed,
        compileErrors: compile?.errors,
        testsPassed: tests?.passed,
        testsFailed: tests?.failed,
      });
      const result = advance(
        state,
        {
          stage: stage as Parameters<typeof advance>[1]["stage"],
          scenePath: stringValue(params.scenePath),
          scriptPath: stringValue(params.scriptPath),
          screenshotPath: stringValue(params.screenshotPath),
          beforeScreenshot: stringValue(params.beforeScreenshot),
          afterScreenshot: stringValue(params.afterScreenshot),
          scoreBefore: numberValue(params.scoreBefore),
          scoreAfter: numberValue(params.scoreAfter),
          passed: typeof params.passed === "boolean" ? params.passed : undefined,
          defect: stringValue(params.defect),
        },
        facts,
      );
      await saveState(result.state);
      if (result.ok && result.wake) {
        await wakeFor(api, result.state, result.wake, result.reason);
      }
      return jsonResult({
        ok: result.ok,
        stage: result.state.stage,
        reason: result.reason,
        state: publicState(result.state),
      });
    },
  };
}

function createProjectTool(editorVersion: string) {
  return {
    name: "unity_create_project",
    label: "Create Unity project",
    description:
      "Create a local Unity project. outputDir is the parent directory, normally D:\\Projects, never an existing Unity project. The command uses --no-cloud and does not delete an existing folder. If the project already exists, do not call this tool again.",
    parameters: Type.Object(
      {
        name: Type.String(),
        outputDir: Type.String(),
        editorVersion: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const name = stringValue(params.name)?.trim();
      const outputDir = stringValue(params.outputDir);
      if (!name || name.includes("..") || /[\\/]/.test(name) || !outputDir) {
        return jsonResult({
          ok: false,
          reason: "name must be a single folder name and outputDir must be the parent directory.",
        });
      }
      const version = stringValue(params.editorVersion) ?? editorVersion;
      const projectPath = path.join(path.resolve(outputDir), name);
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "outputDir must stay under D:\\Projects." });
      }
      const enclosing = await enclosingUnityProject(path.resolve(outputDir));
      if (enclosing) {
        return jsonResult({
          ok: false,
          reason: `outputDir is inside an existing Unity project: ${enclosing}. Use that project. outputDir must be the parent, normally D:\\Projects.`,
        });
      }
      if (await fileExists(projectPath)) {
        return jsonResult({ ok: false, reason: `Project already exists: ${projectPath}` });
      }
      const created = await runCommand(
        "unity",
        [
          "--non-interactive",
          "projects",
          "create",
          name,
          "--output-dir",
          path.resolve(outputDir),
          "--template",
          "2d",
          "--editor-version",
          version,
          "--install-editor",
          "--module",
          "Desktop",
          "--accept-eula",
          "--no-cloud",
          "--format",
          "json",
        ],
        600_000,
      );
      if (created.code !== 0 || !(await fileExists(projectPath))) {
        return jsonResult({ ok: false, reason: trim(`${created.stdout}\n${created.stderr}`) });
      }
      if (!(await gitOk(projectPath))) {
        await runCommand("git", ["-C", projectPath, "init", "-b", "main"], 20_000);
      }
      await ensureIgnore(projectPath);
      return jsonResult({ ok: true, projectPath, editorVersion: version });
    },
  };
}

function executeScriptTool() {
  return {
    name: "unity_execute_script",
    label: "Execute Unity script",
    description:
      "Run C# in the Unity Editor by writing it to a file outside Assets and calling script eval --file. Do not pass inline quoted code.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        code: Type.String(),
        timeoutSeconds: Type.Optional(Type.Number()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "projectPath must stay under D:\\Projects." });
      }
      const code = stringValue(params.code);
      if (!code) {
        return jsonResult({ ok: false, reason: "code is required" });
      }
      const timeout = Math.min(Math.max(numberValue(params.timeoutSeconds) ?? 120, 5), 600);
      const dir = path.join(projectPath, ".openclaw", "eval");
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, "run.cs");
      await writeFile(file, code, "utf8");
      const relative = path.relative(projectPath, file);
      const result = await unity(
        projectPath,
        ["script", "eval", "--file", relative, "--timeout", String(timeout)],
        timeout * 1000 + 10_000,
      );
      return jsonResult({
        ok: result.code === 0,
        output: trim(`${result.stdout}\n${result.stderr}`),
      });
    },
  };
}

function buildWindowsTool() {
  return {
    name: "unity_build_windows",
    label: "Build Windows player",
    description:
      "Build a StandaloneWindows64 player. Success requires result Succeeded, a non-empty exe, and the matching _Data directory. Compiler errors are returned and the build is not started.",
    parameters: Type.Object(
      {
        projectPath: Type.String(),
        outputExe: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const projectPath = path.resolve(stringValue(params.projectPath) ?? "");
      if (!underProjects(projectPath)) {
        return jsonResult({ ok: false, reason: "projectPath must stay under D:\\Projects." });
      }
      const state = await loadState(projectPath);
      const compile = parseCompile(
        (await unity(projectPath, ["script", "recompile_status"], 90_000)).stdout,
      );
      if (compile.failed) {
        state.compileVerified = false;
        state.lastError = compile.errors.join("; ");
        await saveState(state);
        return jsonResult({
          ok: false,
          errors: compile.errors,
          reason: "Compilation is not clean.",
        });
      }
      const outputExe = path.resolve(
        projectPath,
        stringValue(params.outputExe) ??
          path.join("Builds", "StandaloneWindows64", `${path.basename(projectPath)}.exe`),
      );
      await mkdir(path.dirname(outputExe), { recursive: true });
      const built = await unity(
        projectPath,
        [
          "build",
          "run",
          "--target",
          "StandaloneWindows64",
          "--output-path",
          outputExe,
          "--confirm",
          "true",
        ],
        600_000,
      );
      let status = parseBuild((await unity(projectPath, ["build", "status"], 30_000)).stdout);
      const deadline = Date.now() + 120_000;
      while (
        (!status.result || /running|queued|progress/i.test(status.result)) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        status = parseBuild((await unity(projectPath, ["build", "status"], 30_000)).stdout);
      }
      const statusText = `${built.stdout}\nresult: ${status.result ?? "missing"} id: ${status.id ?? "none"}`;
      const exeOk = await fileExists(outputExe);
      const exeSize = exeOk ? ((await stat(outputExe).catch(() => undefined))?.size ?? 0) : 0;
      const dataOk = await fileExists(dataDirForExe(outputExe));
      state.buildPath = outputExe;
      state.buildId = status.id;
      state.buildVerified = false;
      await saveState(state);
      const ok = status.result === "Succeeded" && exeOk && exeSize > 0 && dataOk;
      return jsonResult({
        ok,
        result: status.result ?? "missing",
        buildId: status.id,
        outputExe,
        dataDir: dataDirForExe(outputExe),
        output: trim(statusText),
        reason: ok
          ? "Build files exist. Call workflow_advance BUILD_VERIFIED after COMMITTED."
          : "Build did not produce a verified player.",
      });
    },
  };
}
