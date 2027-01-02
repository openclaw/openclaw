import { lstatSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { readRegularFile, readRegularFileSync, sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { replaceFileAtomic } from "@openclaw/fs-safe/atomic";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isStandaloneRuntimeExecutable } from "../../cli-invocation.mjs";
import { normalizeProfileName, resolveProfileStateDir } from "../cli/profile-utils.js";
import { quoteCliArg, quotePowerShellArg } from "../cli/quote-cli-arg.js";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { ignoreMissingPath, isMissingPathError } from "../infra/errno.js";
import { isExecutableFileAsync, resolveExecutablePathAsync } from "../infra/executable-path.js";
import {
  GIT_RELEASE_LAUNCHER,
  resolveGitReleaseEntrypointForForwardingTree,
  resolveGitReleaseEntrypointForLauncher,
  resolveGitReleaseLauncherForEntrypoint,
  resolveGitReleasePrefix,
} from "../infra/git-release-paths.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { readPackageName } from "../infra/package-json.js";
import { lstatIfExists } from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { appendShellProfilePath, resolveShellConfigRoot } from "../infra/shell-profile.js";
import { decodeUtf8Input } from "../infra/utf8-input.js";
import { getWindowsPowerShellExePath } from "../infra/windows-install-roots.js";
import {
  decodeWindowsLauncherScript,
  encodeWindowsLauncherScript,
} from "../infra/windows-launcher-encoding.js";
import { runExec } from "../process/exec.js";
import { splitShellArgs } from "../utils/shell-argv.js";
import { parseCmdScriptCommandLine, quoteCmdScriptArg } from "./cmd-argv.js";
import { renderCmdSetAssignment } from "./cmd-set.js";
import { isDisposableInstallPath, resolveDurableLayout } from "./durable-service-entrypoint.js";
import { isBunRuntime, isNodeRuntime } from "./runtime-binary.js";
import { resolveServiceEntrypointIndex, summarizeGatewayServiceLayout } from "./service-layout.js";
import type { GatewayServiceInstallArgs } from "./service-types.js";

const signature =
  process.platform === "win32"
    ? "@echo off\r\n@rem OpenClaw managed terminal CLI\r\n"
    : "#!/bin/sh\n# OpenClaw managed terminal CLI\n";
const forwardingSignature = "@echo off\r\n@rem OpenClaw managed terminal forwarding\r\n";
type Snapshot = Awaited<ReturnType<typeof readRegularFile>> | undefined;

function terminalCliPath(stateDir: string): string {
  return path.join(
    stateDir,
    process.platform === "win32" ? "terminal-cli/openclaw.cmd" : "bin/openclaw",
  );
}

async function snapshot(file: string): Promise<Snapshot> {
  if (!(await lstatIfExists(file))) {
    return undefined;
  }
  const value = await readRegularFile({ filePath: file, maxBytes: 1024 * 1024 });
  if (process.platform !== "win32" && value.stat.uid !== process.getuid?.()) {
    throw new Error("file is not user-owned");
  }
  return value;
}

export async function resolveGatewayTerminalCliInstallationPaths(
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const launcher = terminalCliPath(resolveStateDir(env));
  const source = await fs.realpath(launcher).catch(ignoreMissingPath);
  const sourceStat = source ? await lstatIfExists(source) : undefined;
  const previous =
    source && sourceStat?.isFile() && sourceStat.size <= 1024 * 1024
      ? await readRegularFile({ filePath: source, maxBytes: 1024 * 1024 })
      : undefined;
  if (!previous) {
    return [];
  }
  const windows = process.platform === "win32";
  const text = windows ? decodeWindowsLauncherScript(previous) : previous.buffer.toString("utf8");
  if (!text.startsWith(signature) && !(windows && text.startsWith(forwardingSignature))) {
    return [];
  }
  const command = text.trimEnd().split(/\r?\n/u).at(-1) ?? "";
  const words = windows
    ? parseCmdScriptCommandLine(command, { delayedExpansion: false })
    : (splitShellArgs(command) ?? []);
  const paths = [launcher, ...words.filter((word) => path.isAbsolute(word))];
  const { isManagedReleaseLauncher } = await import("../update/launcher.js");
  for (const argument of paths.slice()) {
    const entrypoint =
      resolveGitReleaseEntrypointForForwardingTree(argument) ??
      resolveGitReleaseEntrypointForLauncher(argument);
    const releaseLauncher = entrypoint && resolveGitReleaseLauncherForEntrypoint(entrypoint);
    if (entrypoint && releaseLauncher && (await isManagedReleaseLauncher(releaseLauncher, env))) {
      const releaseRoot = path.dirname(path.dirname(entrypoint));
      if ((await readPackageName(releaseRoot)) === "openclaw") {
        paths.push(releaseLauncher, releaseRoot);
      }
    }
  }
  const { packageRoot } = resolveDurableLayout(env);
  if ((await readPackageName(packageRoot)) === "openclaw") {
    paths.push(packageRoot);
  }
  return paths;
}

async function publish(
  file: string,
  root: string,
  previous: Snapshot,
  content: string | Buffer,
  mode: number,
) {
  const physicalRoot = resolvePathViaExistingAncestorSync(root);
  const physical = resolvePathViaExistingAncestorSync(file);
  if (!isPathInside(physicalRoot, physical)) {
    throw new Error("terminal integration path is linked outside its configured directory");
  }
  await fs.mkdir(path.dirname(physical), { recursive: true });
  await replaceFileAtomic({
    filePath: physical,
    content,
    mode,
    dirMode: "preserve",
    destinationHardlinks: "reject",
    tempPrefix: ".openclaw-terminal",
    assertBeforeMutation: () => {
      if (resolvePathViaExistingAncestorSync(file) !== physical) {
        throw new Error("terminal integration path changed during installation");
      }
      if (!previous) {
        try {
          lstatSync(file);
        } catch (error) {
          if (isMissingPathError(error)) {
            return;
          }
          throw error;
        }
      } else {
        const current = readRegularFileSync({ filePath: file, maxBytes: 1024 * 1024 });
        if (
          sameFileIdentity(current.exactIdentity, previous.exactIdentity) &&
          current.buffer.equals(previous.buffer) &&
          current.stat.mode === previous.stat.mode &&
          current.stat.uid === previous.stat.uid
        ) {
          return;
        }
      }
      throw new Error(
        "terminal integration file changed during installation; keeping operator changes",
      );
    },
  });
}

export async function installGatewayTerminalCli(params: {
  env: NodeJS.ProcessEnv;
  command: Pick<GatewayServiceInstallArgs, "programArguments" | "workingDirectory" | "environment">;
  warn: (message: string) => void;
  refreshOnly?: boolean;
}): Promise<void> {
  const windows = process.platform === "win32";
  const { env, command, warn } = params;
  try {
    const index = resolveServiceEntrypointIndex(command.programArguments);
    const layout = await summarizeGatewayServiceLayout(command);
    const entrypoint = layout?.entrypoint;
    const packageRoot = layout?.packageRoot;
    const runtime = command.programArguments[0] ?? "";
    const commandEntrypoint = index === undefined ? undefined : command.programArguments[index];
    const forwardedEntrypoint =
      commandEntrypoint && resolveGitReleaseEntrypointForForwardingTree(commandEntrypoint);
    const candidateLauncher =
      (forwardedEntrypoint && resolveGitReleaseLauncherForEntrypoint(forwardedEntrypoint)) ??
      commandEntrypoint;
    const expectedLauncher = path.resolve(resolveGitReleasePrefix(env), GIT_RELEASE_LAUNCHER);
    const physicalLauncher =
      candidateLauncher &&
      candidateLauncher !== expectedLauncher &&
      path.basename(candidateLauncher) === GIT_RELEASE_LAUNCHER
        ? await fs.realpath(candidateLauncher).catch(ignoreMissingPath)
        : undefined;
    const releaseLauncher =
      physicalLauncher &&
      physicalLauncher === (await fs.realpath(expectedLauncher).catch(ignoreMissingPath))
        ? expectedLauncher
        : candidateLauncher;
    const { isManagedReleaseLauncher } = await import("../update/launcher.js");
    const usesReleaseLauncher =
      releaseLauncher !== undefined && (await isManagedReleaseLauncher(releaseLauncher, env));
    const packaged =
      index !== undefined &&
      index > 0 &&
      (isNodeRuntime(runtime) || isBunRuntime(runtime)) &&
      (usesReleaseLauncher || path.basename(releaseLauncher ?? "") !== GIT_RELEASE_LAUNCHER) &&
      packageRoot &&
      layout?.entrypointReal &&
      ["openclaw.mjs", "dist/index.js", "dist/index.mjs", "dist/entry.js"].some(
        (name) => path.join(packageRoot, name) === layout.entrypointReal,
      );
    if (
      index === undefined ||
      !entrypoint ||
      (!packaged && !(index === 0 && isStandaloneRuntimeExecutable(runtime)))
    ) {
      warn(
        "Terminal CLI setup skipped: the installed Gateway command has no reusable CLI entrypoint.",
      );
      return;
    }
    const home = resolveRequiredHomeDir(env);
    const profile = normalizeProfileName(env.OPENCLAW_PROFILE) ?? "default";
    const state = resolveProfileStateDir(profile, env, () => home);
    const prefix = [
      ...command.programArguments.slice(0, index),
      usesReleaseLauncher ? releaseLauncher : entrypoint,
    ];
    const contextual =
      (windows
        ? "& " + prefix.map(quotePowerShellArg).join(" ")
        : prefix.map(quoteCliArg).join(" ")) +
      " --profile " +
      profile;
    if (
      path.resolve(resolveStateDir(env)) !== state ||
      path.resolve(resolveConfigPath(env)) !== path.join(state, "openclaw.json")
    ) {
      warn(
        "Terminal default unchanged for custom state/config paths. Keep those environment overrides when running " +
          contextual,
      );
      return;
    }
    const launcher = terminalCliPath(state);
    const terminal = terminalCliPath(path.join(home, ".openclaw"));
    const launcherCommand = windows ? "& " + quotePowerShellArg(launcher) : launcher;
    const existing = await lstatIfExists(launcher);
    const previous = existing?.isFile() ? await snapshot(launcher) : undefined;
    if (params.refreshOnly && !previous) {
      return;
    }
    const previousText = previous
      ? windows
        ? decodeWindowsLauncherScript(previous)
        : previous.buffer.toString("utf8")
      : undefined;
    if (existing && !previousText?.startsWith(signature)) {
      warn("Keeping existing terminal CLI at " + launcher + "; this Gateway: " + contextual);
      return;
    }
    const searchPath: string[] = [];
    for (const dir of (resolveEnvironmentValue(env, "PATH") ?? "").split(path.delimiter)) {
      if (dir && isDisposableInstallPath(await fs.realpath(dir).catch(() => path.resolve(dir)))) {
        continue;
      }
      searchPath.push(dir);
    }
    const selected = await resolveExecutablePathAsync("openclaw", {
      env: { ...env, PATH: searchPath.join(path.delimiter) },
      useCache: false,
    });
    const selectedPath = selected && (await fs.realpath(selected));
    const selectedOther =
      selectedPath && selectedPath !== (await fs.realpath(launcher).catch(() => launcher));
    const selectedReachesGateway =
      launcher === terminal &&
      selectedOther &&
      !path.basename(path.dirname(path.dirname(selectedPath))).startsWith(".openclaw-");
    const terminalExists = await lstatIfExists(terminal);
    let otherConfigured = false;
    if (!terminalExists) {
      for (const name of await fs.readdir(home)) {
        if (
          (name === ".openclaw" || name.startsWith(".openclaw-")) &&
          path.join(home, name) !== state &&
          (await lstatIfExists(path.join(home, name, "openclaw.json")))
        ) {
          otherConfigured = true;
          break;
        }
      }
    }
    const explainUnchanged = (gatewayCommand: string) => {
      if (!selectedReachesGateway) {
        warn(
          "Terminal default unchanged" +
            (otherConfigured ? ": another profile is configured" : ": keeping " + selected) +
            "; this Gateway: " +
            gatewayCommand,
        );
      }
    };
    if (!previous && launcher === terminal && (selectedOther || otherConfigured)) {
      explainUnchanged(contextual);
      return;
    }
    const sqlite = command.environment?.OPENCLAW_SQLITE_LIBRARY?.trim();
    const sqliteLine = sqlite ? `export OPENCLAW_SQLITE_LIBRARY=${quoteCliArg(sqlite)}\n` : "";
    const context = { delayedExpansion: false };
    const shim = windows
      ? signature +
        [
          "setlocal DisableDelayedExpansion",
          `if not defined OPENCLAW_PROFILE ${renderCmdSetAssignment("OPENCLAW_PROFILE", profile, context)}`,
          ...(sqlite ? [renderCmdSetAssignment("OPENCLAW_SQLITE_LIBRARY", sqlite, context)] : []),
          `${prefix.map((arg) => quoteCmdScriptArg(arg, context)).join(" ")} %*`,
          "",
        ].join("\r\n")
      : `${signature}export OPENCLAW_PROFILE="\${OPENCLAW_PROFILE:-${profile}}"\n${sqliteLine}exec ${prefix.map(quoteCliArg).join(" ")} "$@"\n`;
    const content = windows
      ? encodeWindowsLauncherScript({ format: "cmd", content: shim })
      : Buffer.from(shim);
    if (!previous?.buffer.equals(content) || (!windows && (previous.stat.mode & 0o777) !== 0o755)) {
      await publish(launcher, home, previous, content, 0o755);
    }
    if (params.refreshOnly) {
      return;
    }
    if (selectedOther || otherConfigured) {
      explainUnchanged(launcherCommand);
      return;
    }
    if (launcher !== terminal) {
      if (windows) {
        const forwarding = encodeWindowsLauncherScript({
          format: "cmd",
          content: `${forwardingSignature}setlocal DisableDelayedExpansion\r\n${quoteCmdScriptArg(launcher, context)} %*\r\n`,
        });
        if (terminalExists) {
          if (!terminalExists.isFile() || !(await snapshot(terminal))?.buffer.equals(forwarding)) {
            warn("Terminal default unchanged; this Gateway: " + launcherCommand);
            return;
          }
        } else {
          await publish(terminal, home, undefined, forwarding, 0o755);
        }
      } else if (terminalExists) {
        if (!terminalExists.isSymbolicLink() || (await fs.readlink(terminal)) !== launcher) {
          warn("Terminal default unchanged; this Gateway: " + launcherCommand);
          return;
        }
      } else {
        const bin = path.dirname(terminal);
        if (
          !isPathInside(
            resolvePathViaExistingAncestorSync(home),
            resolvePathViaExistingAncestorSync(bin),
          )
        ) {
          throw new Error("terminal bin directory points outside HOME");
        }
        await fs.mkdir(bin, { recursive: true });
        await fs.symlink(launcher, terminal);
      }
    }
    try {
      await installTerminalPath({ home, bin: path.dirname(terminal), env, warn });
    } catch (error) {
      if (!windows) {
        throw error;
      }
      warn(
        "OpenClaw is installed, but PATH setup could not finish: " +
          String(error) +
          "\nIf PATH was saved, sign out and back in before opening a terminal. Run it now from PowerShell with:\n" +
          `& ${quotePowerShellArg(terminal)}`,
      );
    }
  } catch (error) {
    warn("Gateway installed, but terminal CLI setup failed: " + String(error));
  }
}

export async function installDesktopTerminalPath(
  launcher: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const windows = process.platform === "win32";
  const home =
    resolveEnvironmentValue(env, "HOME") ||
    (windows ? resolveEnvironmentValue(env, "USERPROFILE") : undefined);
  if (!home) {
    throw new Error("HOME is not set");
  }
  const expected = path.join(home, ".openclaw/bin", windows ? "openclaw.cmd" : "openclaw");
  const metadata = await lstatIfExists(launcher);
  if (
    launcher !== expected ||
    !metadata?.isFile() ||
    !(await isExecutableFileAsync(launcher, { env }))
  ) {
    throw new Error("Terminal PATH setup requires the executable app-managed CLI launcher.");
  }
  const bytes = await readRegularFile({ filePath: launcher, maxBytes: 65536 });
  const marker = decodeUtf8Input(bytes.buffer, launcher).split(/\r?\n/)[1];
  const prefix = windows ? "@rem # OpenClaw-Tauri runtime v1 " : "# OpenClaw-Tauri runtime v1 ";
  const selection: unknown = marker?.startsWith(prefix)
    ? JSON.parse(marker.slice(prefix.length))
    : undefined;
  if (
    !isRecord(selection) ||
    selection.purpose !== "gateway" ||
    !isRecord(selection.runtime) ||
    typeof selection.runtime.bun !== "string" ||
    typeof selection.entry !== "string" ||
    (await fs.realpath(selection.runtime.bun)) !== (await fs.realpath(process.execPath)) ||
    (await fs.realpath(selection.entry)) !==
      (await fs.realpath(
        selection.runtime.flavor === "aot" ? process.execPath : (process.argv[1] ?? ""),
      ))
  ) {
    throw new Error("Terminal PATH setup requires the CLI currently qualified by the desktop app.");
  }
  const selected = await resolveExecutablePathAsync("openclaw", {
    env: { ...env, PATH: resolveEnvironmentValue(env, "PATH") ?? "" },
    useCache: false,
  });
  if (selected && (await fs.realpath(selected)) !== (await fs.realpath(launcher))) {
    return "Terminal default unchanged; keeping the existing selected CLI: " + selected;
  }
  const profileHome = resolveRequiredHomeDir(env);
  if (!(await lstatIfExists(path.join(profileHome, ".openclaw/openclaw.json")))) {
    for (const directory of (await fs.readdir(profileHome).catch(ignoreMissingPath)) ?? []) {
      if (
        directory.startsWith(".openclaw-") &&
        (await lstatIfExists(path.join(profileHome, directory, "openclaw.json")))
      ) {
        return "Terminal default unchanged; another profile is configured.";
      }
    }
  }
  const warnings: string[] = [];
  await installTerminalPath({
    home,
    bin: path.dirname(launcher),
    env,
    warn: (warning) => warnings.push(warning),
  });
  if (warnings.length > 0) {
    throw new Error("CLI installed, but terminal PATH setup is incomplete: " + warnings.join("\n"));
  }
  return "CLI available in new terminals. Existing CLI configuration and connection are unchanged.";
}

async function installTerminalPath(params: Parameters<typeof installShellPath>[0]) {
  const { home, bin, env, warn } = params;
  if (bin.includes(path.delimiter)) {
    throw new Error(
      "Terminal CLI directory contains the PATH separator; keep the existing PATH unchanged.",
    );
  }
  if (process.platform === "win32") {
    const extensions = (resolveEnvironmentValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
      .toUpperCase()
      .split(";");
    if (!extensions.includes(".CMD")) {
      throw new Error(
        "Terminal PATH setup needs .CMD in PATHEXT to resolve the installed launcher.",
      );
    }
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
      "try {",
      "  $raw = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
      "  $kind = if ($null -eq $raw) { [Microsoft.Win32.RegistryValueKind]::ExpandString } else { $key.GetValueKind('Path') }",
      "  if ($kind -notin @([Microsoft.Win32.RegistryValueKind]::String, [Microsoft.Win32.RegistryValueKind]::ExpandString)) { throw 'User PATH is not a registry string.' }",
      `  $bin = ${quotePowerShellArg(bin)}`,
      "  $entries = @(([string]$raw -split ';') | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_).Trim('\"').TrimEnd('\\', '/') })",
      "  if ($entries -notcontains $bin.TrimEnd('\\', '/')) {",
      "    $next = if ([string]::IsNullOrEmpty($raw)) { $bin } else { $raw + ';' + $bin }",
      "    if ($key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) -cne $raw -or ($null -ne $raw -and $key.GetValueKind('Path') -ne $kind)) { throw 'User PATH changed; retry terminal setup.' }",
      "    $key.SetValue('Path', $next, $kind)",
      "  }",
      "} finally { $key.Dispose() }",
      "Add-Type -Namespace OpenClaw -Name TerminalEnvironment -MemberDefinition '[System.Runtime.InteropServices.DllImport(\"user32.dll\", CharSet=System.Runtime.InteropServices.CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint Msg, System.IntPtr wParam, string lParam, uint flags, uint timeout, out System.IntPtr result);'",
      "$result = [IntPtr]::Zero",
      "if ([OpenClaw.TerminalEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [IntPtr]::Zero, 'Environment', 2, 5000, [ref]$result) -eq [IntPtr]::Zero) { throw 'User PATH saved, but environment notification failed. Sign out and back in before opening a terminal.' }",
    ].join("\n");
    try {
      await runExec(
        getWindowsPowerShellExePath(env),
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { baseEnv: env, timeoutMs: 15000, logOutput: false },
      );
    } catch (error) {
      if (isRecord(error) && typeof error.stderr === "string" && error.stderr.trim()) {
        throw new Error(error.stderr.trim(), { cause: error });
      }
      throw error;
    }
  } else {
    await installShellPath({ home, bin, env, warn });
  }
}

async function installShellPath(params: {
  home: string;
  bin: string;
  env: NodeJS.ProcessEnv;
  warn: (message: string) => void;
}) {
  const { home, bin, env, warn } = params;
  const bashLogin = (await lstatIfExists(path.join(home, ".bash_profile")))
    ? ".bash_profile"
    : (await lstatIfExists(path.join(home, ".bash_login")))
      ? ".bash_login"
      : ".profile";
  const zsh = resolveShellConfigRoot("zsh", env, home);
  const fish = resolveShellConfigRoot("fish", env, home);
  const candidates = [
    { file: path.join(home, ".bashrc"), root: home, shell: "bash" },
    { file: path.join(home, bashLogin), root: home, shell: "bash" },
    { file: appendShellProfilePath(zsh, path.posix, ".zshrc"), root: zsh, shell: "zsh" },
    { file: appendShellProfilePath(zsh, path.posix, ".zprofile"), root: zsh, shell: "zsh" },
    {
      file: appendShellProfilePath(fish, path.posix, "fish", "config.fish"),
      root: env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? fish : home,
      shell: "fish",
    },
  ];
  const shell = path.basename(env.SHELL ?? "/bin/sh");
  if (!["bash", "zsh", "fish", "sh"].includes(shell)) {
    warn("Terminal CLI installed; add " + bin + " to PATH for " + shell + ".");
    return;
  }
  if (shell === "sh" && bashLogin !== ".profile") {
    candidates.push({ file: path.join(home, ".profile"), root: home, shell: "sh" });
  }
  const fishPath = "'" + bin.replaceAll("\\", "\\\\").replaceAll("'", "\\'") + "'";
  for (const target of candidates) {
    if (
      target.shell !== shell &&
      !(shell === "sh" && path.basename(target.file) === ".profile") &&
      !(await lstatIfExists(target.file))
    ) {
      continue;
    }
    try {
      const previous = await snapshot(target.file);
      const current = previous ? decodeUtf8Input(previous.buffer, target.file) : "";
      const line =
        target.shell === "fish"
          ? "if not type -q openclaw; fish_add_path --path --append -- " + fishPath + "; end"
          : 'if ! command -v openclaw >/dev/null 2>&1; then export PATH="$PATH":' +
            quoteCliArg(bin) +
            "; fi";
      if (current.split("\n").includes(line)) {
        continue;
      }
      await publish(
        target.file,
        target.root,
        previous,
        current + (current.endsWith("\n") || !current ? "" : "\n") + line + "\n",
        previous ? previous.stat.mode & 0o777 : 0o644,
      );
    } catch (error) {
      warn(
        "Shell PATH setup skipped " +
          target.file +
          ": " +
          String(error) +
          "; add " +
          bin +
          " to PATH manually.",
      );
    }
  }
}
