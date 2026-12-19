import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hasErrnoCode } from "../../src/infra/errno.js";
import { runUtf8CommandWithTimeout } from "../../src/process/exec.js";
import type { OpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import { createOpenClawTestInstance } from "./openclaw-test-instance.js";

const CLAUDE_CLI_FIXTURE_VERSION = "2.1.299";

type ClaudeCliSpawnProofKind = "native" | "node-leading" | "npm-shim";

export type ClaudeCliSpawnProofLaunch =
  | { kind: "native"; launcher: string }
  | { kind: Exclude<ClaudeCliSpawnProofKind, "native"> };

export type ClaudeCliSpawnProof = {
  kind: ClaudeCliSpawnProofKind;
  platform: NodeJS.Platform;
  command: string;
  entrypoint: string;
  code: number | null;
  stdout: string;
  stderr: string;
  launches: unknown[];
};

const CLAUDE_CLI = String.raw`
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const { randomUUID } = require("node:crypto");
const argv = process.argv.slice(2);
const phase = argv.includes("--version") ? "version" : argv[0] === "auth" ? "auth" : "run";
fs.appendFileSync(process.env.CLAUDE_SPAWN_PROOF_LOG, JSON.stringify({
  phase, platform: process.platform, pid: process.pid, executable: process.execPath,
  entrypoint: process.argv[1], execArgv: process.execArgv,
}) + "\n");
if (phase === "version") { console.log("${CLAUDE_CLI_FIXTURE_VERSION} (Claude Code)"); process.exit(0); }
if (phase === "auth") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "fixture@example.test" }));
  process.exit(0);
}
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
const sessionIndex = argv.indexOf("--session-id");
const sessionId = sessionIndex >= 0 ? argv[sessionIndex + 1] : randomUUID();
const input = createInterface({ input: process.stdin });
input.on("line", line => {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    send({ type: "control_response", response: {
      subtype: "success", request_id: message.request_id,
      response: message.request.subtype === "initialize" ? { commands: [], models: [] } : {},
    } });
  } else if (message.type === "user") {
    send({ type: "system", subtype: "init", session_id: sessionId,
      model: "claude-sonnet-4-6", tools: [], cwd: process.cwd() });
    send({ type: "assistant", session_id: sessionId, message: {
      id: "fixture-message", role: "assistant", model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "PONG" }],
    } });
    send({ type: "result", subtype: "success", is_error: false, result: "PONG",
      session_id: sessionId, duration_ms: 1, num_turns: 1,
      usage: { input_tokens: 1, output_tokens: 1 } });
  }
});
`;

const NPM_CMD = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\node_modules\@anthropic-ai\claude-code\cli.js" %*
`;

const NATIVE_LAUNCHER = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
class ClaudeFixture {
  static string Quote(string value) {
    var result = new StringBuilder("\"");
    int slashes = 0;
    foreach (char c in value) {
      if (c == '\\') { slashes++; continue; }
      result.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
      result.Append(c);
      slashes = 0;
    }
    result.Append('\\', slashes * 2);
    return result.Append('"').ToString();
  }
  static int Main(string[] args) {
    File.AppendAllText(Environment.GetEnvironmentVariable("CLAUDE_SPAWN_PROOF_LOG"),
      "{\"phase\":\"native-launch\",\"platform\":\"win32\",\"pid\":" +
      Process.GetCurrentProcess().Id + "}\n");
    var argv = new List<string>();
    argv.Add(Quote(Environment.GetEnvironmentVariable("CLAUDE_SPAWN_PROOF_ENTRY")));
    foreach (string arg in args) argv.Add(Quote(arg));
    var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("CLAUDE_SPAWN_PROOF_NODE"),
      String.Join(" ", argv)) { UseShellExecute = false };
    using (var child = Process.Start(start)) {
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
`;

const PROCESS_ENV: Record<string, true> = {
  PATH: true,
  PATHEXT: true,
  SYSTEMROOT: true,
  WINDIR: true,
  COMSPEC: true,
  TEMP: true,
  TMP: true,
  TMPDIR: true,
  NUMBER_OF_PROCESSORS: true,
  PROCESSOR_ARCHITECTURE: true,
  PROCESSOR_IDENTIFIER: true,
  OS: true,
  PROGRAMFILES: true,
  "PROGRAMFILES(X86)": true,
  PROGRAMW6432: true,
  ALLUSERSPROFILE: true,
  CI: true,
  HOME: true,
  USERPROFILE: true,
  HOMEDRIVE: true,
  HOMEPATH: true,
  OPENCLAW_HOME: true,
  OPENCLAW_STATE_DIR: true,
  OPENCLAW_CONFIG_PATH: true,
  OPENCLAW_AGENT_DIR: true,
  PI_CODING_AGENT_DIR: true,
};

const NATIVE_LAUNCHER_COMPILE_TIMEOUT_MS = 120_000;

export async function compileClaudeCliNativeLauncher(outputDir: string): Promise<string> {
  const windowsRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!windowsRoot) {
    throw new Error("Native Windows fixture requires SystemRoot");
  }
  const compiler = path.join(windowsRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const source = path.join(outputDir, "ClaudeFixture.cs");
  const launcher = path.join(outputDir, "claude.exe");
  await fs.writeFile(source, NATIVE_LAUNCHER);
  const compiled = await runUtf8CommandWithTimeout(
    [compiler, "/nologo", "/target:exe", `/out:${launcher}`, source],
    { timeoutMs: NATIVE_LAUNCHER_COMPILE_TIMEOUT_MS, killProcessTree: true },
  );
  if (compiled.termination !== "exit" || compiled.code !== 0) {
    throw new Error(
      [
        `Native fixture compilation failed: termination=${compiled.termination} code=${compiled.code} signal=${compiled.signal} timeoutMs=${NATIVE_LAUNCHER_COMPILE_TIMEOUT_MS}`,
        `stdout: ${compiled.stdout}`,
        `stderr: ${compiled.stderr}`,
      ].join("\n"),
    );
  }
  return launcher;
}

export async function runClaudeCliNativeSpawnProof(
  launch: ClaudeCliSpawnProofLaunch,
): Promise<ClaudeCliSpawnProof> {
  const { kind } = launch;
  const env: Record<string, string | undefined> = Object.fromEntries(
    Object.keys(process.env)
      .filter((key) => !Object.hasOwn(PROCESS_ENV, key.toUpperCase()))
      .map((key) => [key, undefined]),
  );
  const instance = await createOpenClawTestInstance({
    name: `claude-cli-spawn-${kind}`,
    env: {
      ...env,
      OPENCLAW_SKIP_PROVIDERS: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
    },
  });
  try {
    if (
      instance.env.HOME !== instance.homeDir ||
      instance.env.OPENCLAW_STATE_DIR !== instance.stateDir ||
      instance.env.OPENCLAW_CONFIG_PATH !== instance.configPath
    ) {
      throw new Error("CLI proof environment lost its isolated state owner");
    }
    const prefix = instance.state.path("npm-prefix");
    const { entrypoint } = await writeClaudeCliFixturePackage(prefix, CLAUDE_CLI, {
      windows: kind !== "native",
      posix: kind === "npm-shim",
    });
    const logPath = instance.state.path("child-launches.jsonl");
    const pathKey = Object.keys(instance.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    instance.env[pathKey] = `${prefix}${path.delimiter}${instance.env[pathKey] ?? ""}`;
    instance.env.CLAUDE_SPAWN_PROOF_LOG = logPath;
    instance.env.CLAUDE_SPAWN_PROOF_NODE = process.execPath;
    instance.env.CLAUDE_SPAWN_PROOF_ENTRY = entrypoint;
    instance.env.CLAUDE_CONFIG_DIR = instance.state.path("claude-home");
    instance.env.APPDATA = instance.state.path("appdata");
    instance.env.LOCALAPPDATA = instance.state.path("local-appdata");
    const command = "claude";
    if (launch.kind === "native") {
      await fs.copyFile(launch.launcher, path.join(prefix, "claude.exe"));
    }
    await instance.state.writeConfig({
      plugins: { entries: { anthropic: { enabled: true } } },
      agents: {
        defaults: {
          workspace: instance.state.workspaceDir,
          model: { primary: "claude-cli/claude-sonnet-4-6" },
          models: { "claude-cli/claude-sonnet-4-6": {} },
        },
      },
    });
    const result = await instance.cli(
      [
        "agent",
        "--local",
        "--session-id",
        randomUUID(),
        "--message",
        "Reply with exactly PONG",
        "--json",
        "--timeout",
        "60",
      ],
      { timeoutMs: 120_000, execPath: process.execPath },
    );
    const log = await fs.readFile(logPath, "utf8").catch((error: unknown) => {
      if (hasErrnoCode(error, "ENOENT")) {
        return "";
      }
      throw error;
    });
    return {
      kind,
      platform: process.platform,
      command,
      entrypoint,
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      launches: log
        .split("\n")
        .filter(Boolean)
        .map((line): unknown => JSON.parse(line)),
    };
  } finally {
    await instance.cleanup();
  }
}

export async function writeClaudeCliFixturePackage(
  prefix: string,
  source: string,
  shims = { windows: true, posix: true },
) {
  const packageDir = path.join(prefix, "node_modules", "@anthropic-ai", "claude-code");
  const entrypoint = path.join(packageDir, "cli.js");
  await fs.mkdir(packageDir, { recursive: true });
  await fs.writeFile(entrypoint, source);
  await fs.writeFile(
    path.join(packageDir, "package.json"),
    JSON.stringify({
      name: "@anthropic-ai/claude-code",
      version: CLAUDE_CLI_FIXTURE_VERSION,
      bin: { claude: "cli.js" },
    }),
  );
  if (shims.windows) {
    await fs.writeFile(path.join(prefix, "claude.cmd"), NPM_CMD.replaceAll("\n", "\r\n"));
  }
  if (shims.posix) {
    await fs.writeFile(
      path.join(prefix, "claude"),
      '#!/bin/sh\nexec node "$(dirname "$0")/node_modules/@anthropic-ai/claude-code/cli.js" "$@"\n',
      { mode: 0o755 },
    );
  }
  return {
    entrypoint,
    command: path.join(prefix, process.platform === "win32" ? "claude.cmd" : "claude"),
  };
}

export async function prepareClaudeResearchCliFixture(
  state: OpenClawTestState,
  fixture: {
    logPath: string;
    sourceUrl: string;
    sourceText: string;
    blockPath: string;
    pidPath: string;
    vetoQuery?: string;
    authProfile?: { id: string; token: string };
  },
) {
  const { prepareCompiledSdkHost } =
    await import("../../src/plugins/compiled-sdk-host.test-support.js");
  const { runtimeProcessEntrypoints } =
    await import("../../src/infra/runtime-process-entrypoints.js");
  const sdkDir = state.path("compiled-sdk");
  await fs.mkdir(sdkDir, { recursive: true });
  const sdkRoot = prepareCompiledSdkHost(
    [
      {
        ...runtimeProcessEntrypoints.serviceChildGroupAnchor,
        root: fileURLToPath(new URL("../../", import.meta.url)),
      },
    ],
    { mode: "link" },
  )(() => sdkDir);
  assert.ok(sdkRoot, "Native CLI fixture requires prepared compiled SDK artifacts");
  state.envVars.OPENCLAW_DEV_SOURCE_ROOT = sdkRoot;
  const prepared = await writeClaudeCliFixturePackage(
    state.path("native-cli"),
    "const fixture = " +
      JSON.stringify(fixture) +
      "\n" +
      String.raw`
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("2.1.299 (Claude Code)"); process.exit(0); }
if (argv[0] === "auth") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0);
}
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
const log = value => fs.appendFileSync(fixture.logPath, JSON.stringify(value) + "\n");
const value = name => argv[argv.indexOf(name) + 1];
const tools = argv.includes("--tools") ? (value("--tools") || "").split(",").filter(Boolean) : [];
const model = argv.includes("--model") ? value("--model") : "claude-sonnet-4-6";
const session = argv.includes("--session-id") ? value("--session-id") : "native-search-fixture";
const authFd = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
const auth = authFd
  ? fixture.authProfile && fs.readFileSync(Number(authFd), "utf8").trim() === fixture.authProfile.token
    ? fixture.authProfile.id : "profile"
  : "native";
const finish = text => {
  send({ type: "assistant", session_id: session, message: { id: "answer", role: "assistant",
    model, content: [{ type: "text", text }] } });
  send({ type: "result", subtype: "success", is_error: false, result: text,
    session_id: session, duration_ms: 1, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } });
};
const respondToPrompt = prompt => {
  const kind = prompt.includes("Use WebSearch to search") ? "search"
    : prompt.includes("Plan research for the request below") ? "plan"
    : prompt.includes("Extract atomic findings") ? "extract"
    : prompt.includes("verdict") ? "audit" : "surface";
  log({ kind, tools, model, pid: process.pid, auth });
  send({ type: "system", subtype: "init", session_id: session, model, tools, cwd: process.cwd() });
  if (kind === "search") {
    send({ type: "control_request", request_id: "unrelated", request: {
      subtype: "can_use_tool", tool_name: "Bash", input: { command: "unrelated" }, tool_use_id: "unrelated-use" } });
  } else {
    finish(kind === "plan" ? JSON.stringify({ questions: ["When was the river restoration completed?"] })
      : kind === "extract" ? JSON.stringify({ findings: [{ statement: fixture.sourceText,
        evidence: [{ sourceId: "S1", quote: fixture.sourceText }] }], gaps: [], queries: [] })
      : kind === "audit" ? JSON.stringify({ verdicts: [{ index: 0, verdict: "supported",
        reason: "The fetched passage supplies the completion date." }], unanswered: [] }) : "READY");
  }
};
const handleControlMessage = message => {
  if (message.type === "control_request") {
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id,
      response: message.request.subtype === "initialize" ? { commands: [], models: [] } : {} } });
  } else if (message.type === "user") {
    const content = message.message.content;
    const prompt = typeof content === "string" ? content : content.map(part => part.text || "").join("\n");
    respondToPrompt(prompt);
  } else if (message.type === "control_response") {
    const id = message.response.request_id;
    const behavior = message.response.response?.behavior;
    const query = message.response.response?.updatedInput?.query;
    log({ kind: "permission", id, behavior, ...(query ? { query } : {}) });
    if (id === "unrelated") {
      send({ type: "control_request", request_id: "search", request: {
        subtype: "can_use_tool", tool_name: "WebSearch", input: { query: "river restoration" }, tool_use_id: "search-use" } });
    } else if (id === "search") {
      if (behavior !== "allow") {
        send({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Search denied"] }); return;
      }
      if (fs.existsSync(fixture.blockPath)) {
        if (fs.readFileSync(fixture.blockPath, "utf8") === "fail") {
          send({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Synthetic native search failure"] });
        } else {
          fs.writeFileSync(fixture.pidPath, String(process.pid));
        }
        return;
      }
      send({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant",
        content: [{ type: "tool_use", id: "search-use", name: "WebSearch", input: { query: "river restoration" } }] } });
      send({ type: "user", parent_tool_use_id: null, message: { role: "user",
        content: [{ type: "tool_result", tool_use_id: "search-use", content: "Search snippet: proposed in 2024." }] },
        tool_use_result: { query: "river restoration", durationSeconds: 0.01,
          results: [{ tool_use_id: "provider-search", content: [{ title: "River report", url: fixture.sourceUrl }] }] } });
      if (fixture.vetoQuery) {
        send({ type: "control_request", request_id: "follow-up", request: {
          subtype: "can_use_tool", tool_name: "WebSearch", input: { query: fixture.vetoQuery }, tool_use_id: "follow-up-use" } });
      } else {
        finish("Search narration is not fetched evidence.");
      }
    } else if (id === "follow-up") {
      finish("Search narration is not fetched evidence.");
    }
  }
};
const inputFormat = argv.includes("--input-format")
  ? value("--input-format")
  : argv.find(arg => arg.startsWith("--input-format="))?.slice("--input-format=".length);
if (inputFormat === "stream-json") {
  createInterface({ input: process.stdin }).on("line", line => {
    handleControlMessage(JSON.parse(line));
  });
} else {
  let plainInput = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => { plainInput += chunk; });
  process.stdin.on("end", () => respondToPrompt(plainInput));
}
`,
  );
  state.envVars.PATH = [path.dirname(prepared.command), process.env.PATH]
    .filter(Boolean)
    .join(path.delimiter);
  state.applyEnv();
}
