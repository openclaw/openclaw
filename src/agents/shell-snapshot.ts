import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { resolveStateDir } from "../config/paths.js";
import { isDangerousHostInheritedEnvVarName } from "../infra/host-env-security.js";
import { LruCache } from "../infra/lru-cache.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { killProcessTree } from "../process/kill-tree.js";
import { withChildProcessOperation } from "../process/spawn-diagnostics.js";
import { spawnPlacedAgentShell } from "../process/spawn-utils.js";
import {
  captureShellSnapshotEnvironment,
  isSafeShellSnapshotEnvironmentName,
  SAFE_ENV_NAMES,
  SECRET_ENV_PATTERN,
  SHELL_SNAPSHOT_INPUT_ENV_NAMES,
} from "./shell-snapshot-env.js";

const SNAPSHOT_VERSION = 1;
const SNAPSHOT_REFRESH_MS = 5 * 60 * 1000;
const SNAPSHOT_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const SNAPSHOT_CACHE_MAX_ENTRIES = 128;
const CAPTURE_MARKER = "__OPENCLAW_SHELL_SNAPSHOT_CAPTURE__";
const ENV_MARKER = "__OPENCLAW_SHELL_SNAPSHOT_ENV__";
const ZSH_FALLBACK_DONE_MARKER = "__SHELL_SNAPSHOT_ZSH_FALLBACK_DONE__";
const EXEC_SHELL_SNAPSHOT_ENV = "OPENCLAW_EXEC_SHELL_SNAPSHOT";
const SNAPSHOT_SHELLS = new Set(["bash", "zsh"]);
const SNAPSHOT_DISABLE_VALUES = new Set(["0", "false", "no", "off"]);
const CAPTURE_ENV_NAMES = new Set([
  ...SHELL_SNAPSHOT_INPUT_ENV_NAMES,
  "HOME",
  "OPENCLAW_SHELL",
  "SHELL",
  "USERPROFILE",
  "ZDOTDIR",
]);
const SECRET_SHELL_STATE_PATTERNS = [
  /\b(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|credential)\b\s*[:=]/i,
  /\b[A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|API_KEY|ACCESS_KEY|SESSION)[A-Z0-9_]*\s*[:=]/,
  /\b(GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_API_KEY|GEMINI_API_KEY)\b/,
  /\b(ghp_|github_pat_|sk-[A-Za-z0-9]|xox[baprs]-|ya29\.|AIza[0-9A-Za-z_-]|AKIA[0-9A-Z]{16})/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
] as const;
const ZSH_COMPLETION_NAME_PATTERN = /^_openclaw(?:_|$)/;
const ZSH_GENERATED_COMPLETION_BODY_PATTERN =
  /^\s*(?:(?:local -a commands\s+)?(?:local -a options\s+)?_arguments\s+(?:-s\s+)?-C\b)/;

// Fallback for zsh profiles where generated completion functions (`_openclaw_*` whose
// bodies open with optional `local -a commands`/`options` and `_arguments [-s] -C `)
// contain specs like `--password=` that trip `SECRET_SHELL_STATE_PATTERNS`. Dumps
// aliases and `${(@kv)functions[@]}` as NUL-separated records in one `builtin print -rN`
// call only when `_openclaw_root_completion` is loaded; TypeScript reads it only if
// `main`'s plain capture was rejected by `SECRET_SHELL_STATE_PATTERNS`.
function buildZshFallbackCaptureCommand(fallbackOutputPath: string): string {
  return [
    "if (( ${+functions[_openclaw_root_completion]} )) 2>/dev/null; then",
    `  ( argv=("\${(@kv)functions[@]}"); \\disable -f builtin command print alias 2>/dev/null || true; argv=("$(\\builtin alias -L 2>/dev/null)" "$@") && builtin print -rN -- "$@" ${shQuote(ZSH_FALLBACK_DONE_MARKER)} ) >| ${shQuote(fallbackOutputPath)} 2>/dev/null || true`,
    "fi",
  ].join("\n");
}

type ShellSnapshotWrapOptions = {
  enabled?: boolean;
  command: string;
  shell: string;
  shellArgs: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  shellPathBaseline?: string;
};

const snapshotCache = new LruCache<{ createdAtMs: number; promise: Promise<string | null> }>(
  SNAPSHOT_CACHE_MAX_ENTRIES,
);
let cleanupPromise: Promise<void> | null = null;

export async function maybeWrapCommandWithShellSnapshot(
  opts: ShellSnapshotWrapOptions,
): Promise<string> {
  if (
    opts.enabled === false ||
    process.platform === "win32" ||
    isExecShellSnapshotDisabled(process.env) ||
    !isSupportedSnapshotShell(opts.shell, opts.shellArgs)
  ) {
    return opts.command;
  }

  try {
    const snapshotPath = await getOrCreateShellSnapshot(opts);
    return snapshotPath
      ? buildSnapshotWrappedCommand(
          opts.command,
          snapshotPath,
          buildRuntimeEnvRestoreScript(opts.env, opts.shellPathBaseline),
        )
      : opts.command;
  } catch {
    return opts.command;
  }
}

function resolveShellSnapshotDir(env: Record<string, string | undefined> = process.env): string {
  return path.join(resolveStateDir(env as NodeJS.ProcessEnv), "cache", "shell-snapshots");
}

function isSupportedSnapshotShell(shell: string, shellArgs: string[]): boolean {
  return shellArgs.includes("-c") && SNAPSHOT_SHELLS.has(path.basename(shell));
}

function isExecShellSnapshotDisabled(env: Record<string, string | undefined>): boolean {
  const value = env[EXEC_SHELL_SNAPSHOT_ENV]?.trim().toLowerCase();
  return Boolean(value && SNAPSHOT_DISABLE_VALUES.has(value));
}

async function getOrCreateShellSnapshot(opts: ShellSnapshotWrapOptions): Promise<string | null> {
  const key = buildSnapshotKey(opts);
  const cached = snapshotCache.get(key);
  const now = Date.now();
  if (cached && now - cached.createdAtMs < SNAPSHOT_REFRESH_MS) {
    return await cached.promise;
  }
  const created = createShellSnapshot(opts, key, Boolean(cached));
  snapshotCache.set(key, { createdAtMs: now, promise: created });
  return await created;
}

function buildSnapshotKey(opts: ShellSnapshotWrapOptions): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: SNAPSHOT_VERSION,
        shell: opts.shell,
        shellArgs: opts.shellArgs,
        cwd: path.resolve(opts.cwd),
        home: getTrustedShellHome(),
        stateDir: resolveStateDir(process.env),
        env: buildSafeEnvSignature(buildTrustedSnapshotCaptureEnv(opts)),
        shellPathBaseline: opts.shellPathBaseline,
        zdotdir: process.env.ZDOTDIR?.trim() || getTrustedShellHome(),
      }),
    )
    .digest("hex");
}

function buildSafeEnvSignature(
  env: Record<string, string | undefined>,
): Array<[string, string | null]> {
  return [...SAFE_ENV_NAMES]
    .toSorted()
    .map((key): [string, string | null] => [key, env[key] ?? null]);
}

function getTrustedShellHome(): string {
  const configuredHome =
    readNonBlankString(process.env.HOME) ?? readNonBlankString(process.env.USERPROFILE);
  if (configuredHome) {
    return configuredHome;
  }
  const accountHome = readNonBlankString(os.userInfo().homedir);
  if (!accountHome) {
    throw new Error("Unable to resolve the current user's home directory");
  }
  return accountHome;
}

async function createShellSnapshot(
  opts: ShellSnapshotWrapOptions,
  key: string,
  forceRefresh: boolean,
): Promise<string | null> {
  const snapshotDir = resolveShellSnapshotDir(process.env);
  await fs.mkdir(snapshotDir, { recursive: true, mode: 0o700 });
  cleanupPromise ??= cleanupStaleSnapshots(snapshotDir);
  void cleanupPromise;

  const snapshotPath = path.join(snapshotDir, `${key}.sh`);
  if (!forceRefresh && (await isFreshSnapshot(snapshotPath))) {
    return snapshotPath;
  }

  const capture = await captureShellSnapshot(opts);
  if (!capture) {
    return null;
  }

  const tmpPath = path.join(snapshotDir, `${key}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmpPath, capture, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(tmpPath, 0o600);
  if (!(await validateSnapshot(opts, tmpPath))) {
    await fs.rm(tmpPath, { force: true });
    return null;
  }
  await fs.rename(tmpPath, snapshotPath);
  await fs.chmod(snapshotPath, 0o600);
  return snapshotPath;
}

async function isFreshSnapshot(snapshotPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(snapshotPath);
    return Date.now() - stat.mtimeMs < SNAPSHOT_REFRESH_MS;
  } catch {
    return false;
  }
}

async function validateSnapshot(
  opts: ShellSnapshotWrapOptions,
  snapshotPath: string,
): Promise<boolean> {
  const exitCode = await runShell({
    shell: opts.shell,
    shellArgs: opts.shellArgs,
    cwd: opts.cwd,
    env: buildTrustedSnapshotCaptureEnv(opts),
    command: `. ${shQuote(snapshotPath)} >/dev/null 2>&1`,
    timeoutMs: 2_000,
  });
  return exitCode === 0;
}

async function captureShellSnapshot(opts: ShellSnapshotWrapOptions): Promise<string | null> {
  const shellName = path.basename(opts.shell);
  const directory = await fs.mkdtemp(
    path.join(resolvePreferredOpenClawTmpDir(), "openclaw-shell-snapshot-"),
  );
  try {
    await fs.chmod(directory, 0o700);
    const captureOutputPath = path.join(directory, "snapshot.out");
    await using output = await fs.open(
      captureOutputPath,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await output.chmod(0o600);
    const fallbackOutputPath =
      shellName === "zsh" ? path.join(directory, "fallback.out") : undefined;
    await using fallbackOutput = fallbackOutputPath
      ? await fs.open(
          fallbackOutputPath,
          constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        )
      : undefined;
    if (fallbackOutput) {
      await fallbackOutput.chmod(0o600);
    }
    const environmentArgv = [
      process.execPath,
      ...resolveRuntimeWorkerArgv(
        resolveRuntimeProcessEntrypointUrl("shellSnapshotEnvironment"),
        process.execPath,
      ),
    ];
    const captureCommand = [
      "{",
      shellName === "zsh"
        ? `if [ -r "\${ZDOTDIR:-$HOME}/.zshrc" ]; then . "\${ZDOTDIR:-$HOME}/.zshrc"; fi`
        : ":",
      `printf '\\n%s\\n' ${shQuote(CAPTURE_MARKER)}`,
      shellName === "zsh" ? "alias -L 2>/dev/null || true" : "alias 2>/dev/null || true",
      "(typeset -f 2>/dev/null || declare -f 2>/dev/null || true)",
      `printf '\\n%s\\n' ${shQuote(ENV_MARKER)}`,
      environmentArgv.map(shQuote).join(" "),
      `} > ${shQuote(captureOutputPath)}`,
      ...(fallbackOutputPath
        ? [
            "case $? in",
            "  0)",
            buildZshFallbackCaptureCommand(fallbackOutputPath),
            "  ;;",
            "  *) exit $? ;;",
            "esac",
          ]
        : []),
    ].join("\n");

    const captureEnv = buildTrustedSnapshotCaptureEnv(opts);
    const exitCode = await runShell({
      shell: opts.shell,
      shellArgs: shellName === "bash" ? ["-i", "-c"] : ["-f", "-i", "-c"],
      cwd: opts.cwd,
      env: captureEnv,
      command: captureCommand,
      timeoutMs: 5_000,
    });
    if (exitCode !== 0) {
      return null;
    }
    const stdout = await output.readFile("utf8");
    const plainSnapshot = buildSnapshotFile(stdout, opts.shellPathBaseline, captureEnv.PATH);
    if (plainSnapshot !== null || !fallbackOutput || !isPlainCaptureRejectedBySecrets(stdout)) {
      return plainSnapshot;
    }
    const fallbackRaw = await fallbackOutput.readFile("utf8");
    return buildFallbackSnapshotFile(stdout, fallbackRaw, opts.shellPathBaseline, captureEnv.PATH);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

function buildSnapshotCaptureEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => CAPTURE_ENV_NAMES.has(key) && !SECRET_ENV_PATTERN.test(key),
    ),
  );
}

function buildTrustedSnapshotCaptureEnv(
  opts: ShellSnapshotWrapOptions,
): Record<string, string | undefined> {
  const env = buildSnapshotCaptureEnv(process.env);
  env.HOME = getTrustedShellHome();
  if (opts.env.OPENCLAW_SHELL === "exec") {
    env.OPENCLAW_SHELL = "exec";
  }
  return env;
}

function extractPlainShellState(stdout: string): {
  shellState: string;
  envRaw: string;
} | null {
  const captureIndex = stdout.indexOf(CAPTURE_MARKER);
  const envIndex = stdout.indexOf(ENV_MARKER);
  if (captureIndex === -1 || envIndex === -1 || envIndex <= captureIndex) {
    return null;
  }

  const shellState = stdout
    .slice(captureIndex + CAPTURE_MARKER.length, envIndex)
    .trim()
    .split(/\r?\n/)
    .filter((line) => !line.includes(CAPTURE_MARKER) && !line.includes(ENV_MARKER))
    .join("\n");
  return {
    shellState,
    envRaw: stdout.slice(envIndex + ENV_MARKER.length).trim(),
  };
}

function isPlainCaptureRejectedBySecrets(stdout: string): boolean {
  const extracted = extractPlainShellState(stdout);
  return (
    extracted !== null &&
    SECRET_SHELL_STATE_PATTERNS.some((pattern) => pattern.test(extracted.shellState))
  );
}

function formatSnapshotFile(
  shellState: string,
  envRaw: string,
  shellPathBaseline?: string,
  capturePath?: string,
): string {
  const exports = parseSafeEnvExports(envRaw, shellPathBaseline, capturePath);

  return [
    "# OpenClaw exec shell snapshot. Generated; do not edit.",
    'if [ -n "${BASH_VERSION:-}" ]; then shopt -s expand_aliases 2>/dev/null || true; fi',
    "unalias -a 2>/dev/null || true",
    shellState,
    exports,
    "",
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n");
}

function buildSnapshotFile(
  stdout: string,
  shellPathBaseline?: string,
  capturePath?: string,
): string | null {
  const extracted = extractPlainShellState(stdout);
  if (!extracted) {
    return null;
  }
  if (SECRET_SHELL_STATE_PATTERNS.some((pattern) => pattern.test(extracted.shellState))) {
    return null;
  }
  return formatSnapshotFile(extracted.shellState, extracted.envRaw, shellPathBaseline, capturePath);
}

function buildFallbackSnapshotFile(
  stdout: string,
  fallbackRaw: string,
  shellPathBaseline?: string,
  capturePath?: string,
): string | null {
  const extracted = extractPlainShellState(stdout);
  if (!extracted) {
    return null;
  }
  const records = fallbackRaw.split("\0");
  if (
    records.length < 3 ||
    records[records.length - 1] !== "" ||
    records[records.length - 2] !== ZSH_FALLBACK_DONE_MARKER
  ) {
    return null;
  }
  const aliasesText = (records[0] ?? "").trim();
  const functionRecords = records.slice(1, -2);
  if (functionRecords.length % 2 !== 0) {
    return null;
  }

  let sawRootCompletion = false;
  const keptFunctions: string[] = [];
  for (let index = 0; index < functionRecords.length; index += 2) {
    const name = functionRecords[index];
    const body = functionRecords[index + 1];
    if (!name || body === undefined) {
      return null;
    }
    if (name === "_openclaw_root_completion") {
      sawRootCompletion = true;
    }
    const formatted = `${shQuote(name)} () {\n${body}\n}`;
    if (SECRET_SHELL_STATE_PATTERNS.some((pattern) => pattern.test(formatted))) {
      if (
        ZSH_COMPLETION_NAME_PATTERN.test(name) &&
        ZSH_GENERATED_COMPLETION_BODY_PATTERN.test(body)
      ) {
        continue;
      }
      return null;
    }
    keptFunctions.push(formatted);
  }
  if (!sawRootCompletion) {
    return null;
  }

  const shellState = [aliasesText, ...keptFunctions].filter(Boolean).join("\n");
  if (!shellState || SECRET_SHELL_STATE_PATTERNS.some((pattern) => pattern.test(shellState))) {
    return null;
  }
  return formatSnapshotFile(shellState, extracted.envRaw, shellPathBaseline, capturePath);
}

function parseSafeEnvExports(
  envJson: string,
  shellPathBaseline?: string,
  capturePath?: string,
): string {
  const parsed = safeParseJsonRecord(envJson);
  if (!parsed) {
    return "";
  }
  const captured = captureShellSnapshotEnvironment(parsed);
  if (captured.PATH !== undefined && shellPathBaseline !== undefined) {
    captured.PATH = reconcileSnapshotPath(capturePath, captured.PATH, shellPathBaseline);
  }
  return Object.entries(captured)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `export ${key}=${shQuote(value)}`)
    .join("\n");
}

function reconcileSnapshotPath(
  capturePath: string | undefined,
  capturedPath: string,
  shellPathBaseline: string,
): string {
  if (capturedPath === capturePath) {
    return shellPathBaseline;
  }
  const inherited = capturePath?.split(path.delimiter) ?? [];
  const captured = capturedPath.split(path.delimiter);
  const baseline = shellPathBaseline.split(path.delimiter);
  const inheritedPaths = new Set(inherited);
  const capturedPaths = new Set(captured);
  const first = captured.findIndex((directory) => inheritedPaths.has(directory));
  const last = captured.findLastIndex((directory) => inheritedPaths.has(directory));
  const retained = inherited.filter((directory) => capturedPaths.has(directory));
  if (
    first >= 0 &&
    inheritedPaths.size === inherited.length &&
    last - first + 1 === retained.length &&
    retained.every((directory, index) => captured[first + index] === directory)
  ) {
    const prefix = captured.slice(0, first);
    const suffix = captured.slice(last + 1);
    const overlaps = new Map<string, number>();
    for (const directory of [...prefix, ...suffix]) {
      overlaps.set(directory, (overlaps.get(directory) ?? 0) + 1);
    }
    const core = baseline.filter((directory) => {
      if (inheritedPaths.has(directory) && !capturedPaths.has(directory)) {
        return false;
      }
      const remaining = overlaps.get(directory) ?? 0;
      if (remaining > 0) {
        overlaps.set(directory, remaining - 1);
        return false;
      }
      return true;
    });
    return [...prefix, ...core, ...suffix].join(path.delimiter);
  }
  const knownPaths = new Set([...inherited, ...captured]);
  for (const directory of baseline) {
    if (!knownPaths.has(directory)) {
      captured.push(directory);
      knownPaths.add(directory);
    }
  }
  return captured.join(path.delimiter);
}

function buildRuntimeEnvRestoreScript(
  env: Record<string, string | undefined>,
  shellPathBaseline = process.env.PATH,
): string {
  return [...new Set([...Object.keys(process.env), ...Object.keys(env)])]
    .filter(isSafeShellSnapshotEnvironmentName)
    .toSorted()
    .filter((key) => {
      const inheritedValue =
        key === "PATH"
          ? shellPathBaseline
          : !SHELL_SNAPSHOT_INPUT_ENV_NAMES.has(key) && isDangerousHostInheritedEnvVarName(key)
            ? undefined
            : process.env[key];
      return env[key] !== inheritedValue;
    })
    .map((key) =>
      typeof env[key] === "string" ? `export ${key}=${shQuote(env[key])}` : `unset ${key}`,
    )
    .join("\n");
}

function buildSnapshotWrappedCommand(
  command: string,
  snapshotPath: string,
  runtimeEnvRestoreScript: string,
): string {
  return [
    `if [ -r ${shQuote(snapshotPath)} ]; then . ${shQuote(snapshotPath)}; fi`,
    runtimeEnvRestoreScript,
    `eval ${shQuote(command)}`,
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n");
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function runShell(opts: {
  shell: string;
  shellArgs: string[];
  command: string;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<number | null> {
  return await new Promise((resolve) => {
    const child = withChildProcessOperation("shell.snapshot", () =>
      spawnPlacedAgentShell(
        opts.shell,
        [...opts.shellArgs, opts.command],
        {
          cwd: opts.cwd,
          detached: process.platform !== "win32",
          env: opts.env,
          stdio: "ignore",
          windowsHide: true,
        },
        undefined,
      ),
    );
    let settled = false;
    const finish = (status: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (child.pid) {
        killProcessTree(child.pid, { graceMs: 0, detached: true });
      } else {
        child.kill("SIGKILL");
      }
      resolve(status);
    };
    child.once("spawn", () => {
      if (settled && child.pid) {
        killProcessTree(child.pid, { graceMs: 0, detached: true });
      }
    });
    const timeout = setTimeout(() => {
      killProcessTree(child.pid ?? 0, { graceMs: 250, detached: true });
      finish(null);
    }, opts.timeoutMs);
    child.on("error", () => {
      finish(null);
    });
    child.on("exit", (status) => {
      setTimeout(() => finish(status), 250);
    });
    child.on("close", finish);
  });
}

async function cleanupStaleSnapshots(snapshotDir: string): Promise<void> {
  const cutoff = Date.now() - SNAPSHOT_MAX_AGE_MS;
  let entries: string[];
  try {
    entries = await fs.readdir(snapshotDir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => entry.endsWith(".sh") || entry.endsWith(".tmp"))
      .map(async (entry) => {
        const target = path.join(snapshotDir, entry);
        try {
          const stat = await fs.stat(target);
          if (stat.mtimeMs < cutoff) {
            await fs.rm(target, { force: true });
          }
        } catch {}
      }),
  );
}
