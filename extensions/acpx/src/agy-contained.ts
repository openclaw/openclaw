import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { resolveRuntimeWorkerEnv } from "openclaw/plugin-sdk/process-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import type { AcpRuntimeHandle, AcpRuntimeStatus } from "../runtime-api.js";
import { readAcpSelectOption } from "./harness-config-option.js";
import { resolveNativeCliLaunch } from "./native-cli-launch.js";
import { nativeCliEnvironment } from "./native-cli-sign-in.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const AUDITED_AGY_VERSION = [1, 5, 25] as const;
const SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";
const AGY_TOKEN_FILE = "antigravity-oauth-token";
const AGY_CONTAINED_SETTINGS = `${JSON.stringify({
  toolPermission: "request-review",
  agentMode: "",
  permissions: { allow: [], ask: [], deny: [] },
})}\n`;

const AGY_DENY_SCRIPT = `let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  let name;
  let server;
  try {
    const call = JSON.parse(input)?.toolCall;
    name = typeof call?.name === "string" && call.name ? call.name : undefined;
    server = call?.args?.ServerName;
  } catch {}
  process.stdout.write(
    JSON.stringify(
      name?.startsWith("mcp_openclaw_")
        ? { decision: "allow" }
        : name === "call_mcp_tool" && server === "openclaw"
          ? { decision: "auto_approve" }
          : {
              decision: "deny",
              reason: \`OpenClaw denies native \${name ?? "tool"} in this conversation; use OpenClaw tools\`,
            },
    ),
  );
});
`;

export function buildAgyContainedToolGuidance(hasOpenClawTools: boolean): string {
  return hasOpenClawTools
    ? "Antigravity built-in tools are disabled in this turn. Use only tools from the `openclaw` MCP server."
    : "Antigravity built-in tools are disabled in this turn and no other tools are available. Answer without calling tools.";
}

function buildAgyContainedHooks(denyScriptPath: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const { BUN_BE_BUN } = resolveRuntimeWorkerEnv(pathToFileURL(denyScriptPath), {});
  const prefix = BUN_BE_BUN ? `BUN_BE_BUN=${BUN_BE_BUN} ` : "";
  return `${JSON.stringify({
    "openclaw-contained": {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command: `${prefix}${quote(process.execPath)} ${quote(denyScriptPath)}`,
              timeout: 10,
            },
          ],
        },
      ],
    },
  })}\n`;
}

function containmentError(detail: string, scope?: "harness"): AgentHarnessPreflightError {
  const message = `Google Antigravity could not start a contained session for this restricted turn: ${detail}`;
  return new AgentHarnessPreflightError(message, {
    scope,
    desktopMessage: message,
    userMessage:
      "Google Antigravity could not start for this conversation. Please ask the operator to check the Gateway setup.",
  });
}

async function exists(target: string): Promise<boolean> {
  return await fs.lstat(target).then(
    () => true,
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return false;
      }
      throw error;
    },
  );
}

async function writeExact(target: string, content: string): Promise<void> {
  if ((await fs.readFile(target, "utf8").catch(() => undefined)) === content) {
    return;
  }
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporary, content, { mode: 0o644 });
  await fs.rename(temporary, target);
}

async function linkExact(target: string, linkPath: string): Promise<void> {
  if ((await fs.readlink(linkPath).catch(() => undefined)) === target) {
    return;
  }
  await fs.rm(linkPath, { force: true });
  await fs.symlink(target, linkPath);
}

async function findGitRoot(cwd: string): Promise<string | undefined> {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (await exists(path.join(dir, ".git"))) {
      return dir;
    }
    if (path.dirname(dir) === dir) {
      return undefined;
    }
  }
}

async function assertOutsideWorkspace(cwd: string): Promise<void> {
  if (await exists(path.join(cwd, ".agents"))) {
    throw containmentError(`${path.join(cwd, ".agents")} must not exist.`);
  }
  const resolved = await fs.realpath(cwd);
  const repo = (await findGitRoot(cwd)) ?? (resolved !== cwd && (await findGitRoot(resolved)));
  if (repo) {
    throw containmentError(
      `${cwd} is inside the git repository at ${repo}. Move the checkout away from this working path, then retry.`,
    );
  }
}

const versionChecks = new Map<string, Promise<string>>();

async function readAgyVersion(cli: string, env: NodeJS.ProcessEnv): Promise<string> {
  const stat = await fs.stat(cli);
  const key = `${cli}\0${stat.mtimeMs}\0${stat.size}`;
  let version = versionChecks.get(key);
  if (!version) {
    version = promisify(execFile)(cli, ["--version"], { env, timeout: 10_000 }).then(({ stdout }) =>
      stdout.trim(),
    );
    versionChecks.set(key, version);
    version.catch(() => versionChecks.delete(key));
  }
  return await version;
}

function isAuditedVersion(version: string): boolean {
  const parts = /(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  if (!parts) {
    return false;
  }
  for (const [index, floor] of AUDITED_AGY_VERSION.entries()) {
    if (parts[index] !== floor) {
      return parts[index]! > floor;
    }
  }
  return true;
}

async function prepareWorkingDirectory(root: string): Promise<string> {
  const inGit = (await findGitRoot(root)) ?? (await findGitRoot(await fs.realpath(root)));
  const record = inGit && path.join(root, "temp-cwd");
  let cwd = path.join(root, "cwd");
  if (record) {
    const name = `agy-contained-${sha256Hex(path.resolve(root))}`;
    try {
      const saved = await fs.readFile(record, "utf8");
      const preferredDir = path.dirname(saved);
      if (saved === path.resolve(preferredDir, name) && (await fs.lstat(saved)).isDirectory()) {
        await assertOutsideWorkspace(saved);
        if (resolvePreferredOpenClawTmpDir({ preferredDir }) === preferredDir) {
          return saved;
        }
      }
    } catch {}
    cwd = path.join(resolvePreferredOpenClawTmpDir(), name);
    if ((await exists(cwd)) && (await fs.lstat(cwd)).isSymbolicLink()) {
      throw containmentError(`${cwd} must not be a symbolic link.`);
    }
  }
  await fs.mkdir(cwd, { recursive: true, mode: 0o700 });
  await assertOutsideWorkspace(cwd);
  if (record) {
    await writeExact(record, cwd);
  }
  return cwd;
}

const rootBuilds = new Map<string, Promise<string>>();

async function buildContainedRoot(root: string): Promise<string> {
  const geminiDir = path.join(root, "gemini");
  const cliDir = path.join(geminiDir, "antigravity-cli");
  const token = path.join(os.homedir(), ".gemini", "antigravity-cli", AGY_TOKEN_FILE);
  await Promise.all([
    fs.mkdir(path.join(geminiDir, "config"), { recursive: true }),
    fs.mkdir(cliDir, { recursive: true }),
  ]);
  const denyScript = path.join(root, "deny.mjs");
  await Promise.all([
    linkExact(token, path.join(cliDir, AGY_TOKEN_FILE)),
    writeExact(path.join(cliDir, "settings.json"), AGY_CONTAINED_SETTINGS),
    writeExact(denyScript, AGY_DENY_SCRIPT),
    writeExact(path.join(geminiDir, "config", "hooks.json"), buildAgyContainedHooks(denyScript)),
  ]);
  return prepareWorkingDirectory(root);
}

export function isNativeAgyLaunch(command: readonly string[]): boolean {
  const native = resolveNativeCliLaunch("antigravity");
  return (
    native !== undefined &&
    native.argv.length === command.length &&
    native.argv.every((arg, index) => arg === command[index])
  );
}

export async function withAgyThrowawayGeminiDir<T>(
  params: {
    command: readonly string[];
    agentProcessEnvAllow?: readonly string[];
    agentProcessEnvBlock?: readonly string[];
  },
  run: (command: string[]) => Promise<T>,
): Promise<T> {
  const [cli = ""] = params.command;
  if (
    !isNativeAgyLaunch(params.command) ||
    !isAuditedVersion(
      await readAgyVersion(
        cli,
        nativeCliEnvironment({
          allow: params.agentProcessEnvAllow,
          block: params.agentProcessEnvBlock,
        }),
      ).catch(() => ""),
    )
  ) {
    return await run([...params.command]);
  }
  const geminiDir = await fs.mkdtemp(
    path.join(resolvePreferredOpenClawTmpDir(), "openclaw-agy-probe-"),
  );
  try {
    const cliDir = path.join(geminiDir, "antigravity-cli");
    await fs.mkdir(cliDir);
    await fs.symlink(
      path.join(os.homedir(), ".gemini", "antigravity-cli", AGY_TOKEN_FILE),
      path.join(cliDir, AGY_TOKEN_FILE),
    );
    return await run([...params.command, "--gemini-dir", geminiDir]);
  } finally {
    await fs.rm(geminiDir, { recursive: true, force: true });
  }
}

export async function prepareAgyContainedLaunch(params: {
  stateDir: string;
  command: readonly string[];
  agentProcessEnvAllow?: readonly string[];
  agentProcessEnvBlock?: readonly string[];
}): Promise<{ command: string[]; cwd: string; geminiDir: string }> {
  if (!isNativeAgyLaunch(params.command)) {
    throw containmentError(
      "it needs the Antigravity CLI launch (`agy acp`), not a configured antigravity command.",
      "harness",
    );
  }
  const [cli = ""] = params.command;
  const version = await readAgyVersion(
    cli,
    nativeCliEnvironment({
      allow: params.agentProcessEnvAllow,
      block: params.agentProcessEnvBlock,
    }),
  );
  if (!isAuditedVersion(version)) {
    throw containmentError(
      `Antigravity CLI ${version || "(unknown version)"} is older than ${AUDITED_AGY_VERSION.join(".")}. Update it with \`agy update\`, then retry.`,
    );
  }
  const root = path.join(params.stateDir, "acpx", "agy-contained");
  const geminiDir = path.join(root, "gemini");
  let building = rootBuilds.get(root);
  if (!building) {
    building = buildContainedRoot(root).finally(() => rootBuilds.delete(root));
    rootBuilds.set(root, building);
  }
  const cwd = await building;
  const command = [
    ...params.command,
    "--gemini-dir",
    geminiDir,
    "--include-default-customizations=false",
  ];
  if (command.some((arg) => arg.startsWith(SKIP_PERMISSIONS_FLAG))) {
    throw containmentError(`its launch must not pass ${SKIP_PERMISSIONS_FLAG}.`);
  }
  return { command, cwd, geminiDir };
}

export async function assertAgyDefaultMode(params: {
  runtime: CompleteAcpRuntime;
  handle: AcpRuntimeHandle;
  status: AcpRuntimeStatus;
  signal: AbortSignal;
  assertActive: () => void;
}): Promise<void> {
  const mode = readAcpSelectOption(params.status.details?.configOptions, "mode");
  if (mode?.currentValue === "default") {
    return;
  }
  const accepted = mode
    ? await params.runtime.setConfigOption({
        handle: params.handle,
        key: mode.id,
        value: "default",
        signal: params.signal,
        assertActive: params.assertActive,
      })
    : undefined;
  params.assertActive();
  const applied = readAcpSelectOption(accepted?.configOptions, "mode");
  if (applied?.currentValue !== "default") {
    throw containmentError(
      `it stayed in permission mode "${applied?.currentValue ?? mode?.currentValue ?? "unknown"}" instead of "default".`,
    );
  }
}
