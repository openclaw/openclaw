import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP = "/Applications/Parallels Desktop.app/Contents";
const MAX_TIMEOUT_MS = 2_147_483_647;
const CLI_EXIT_CODE_PARAMETERS: Record<string, { posix?: number; windows?: number }> = {
  "759030a682c31ae71878ab71f1bf1560957ff89308c9de621d1b9bee4b9fcd80": { posix: 0x13e },
  aa112c4e83bb63ae4fe88ef3fbc76aeba643cb7e1fcd3acdc12f00b4ac3d45b3: { posix: 0x13e },
  "2f61a1c60db2d51591fb8479a248a982a81658f136f1501a94733b7a81731c57": { windows: 0x13d },
};

class BuildError extends Error {
  exitCode: number;
  constructor(code: number) {
    super(`native client build failed (exit ${code})`);
    this.exitCode = code === 129 || code === 130 || code === 143 ? code : 125;
  }
}

export function parseWrapperArgs(argv: string[]) {
  let timeoutMs = 1_800_000;
  let deadlineNs: bigint | undefined;
  let windows = false;
  let index = 0;
  while (index < argv.length && argv[index]!.startsWith("-")) {
    const argument = argv[index++]!;
    if (argument === "--") break;
    if (argument === "--help" || argument === "-h") {
      return { timeoutMs, deadlineNs, windows, args: [], help: true };
    }
    if (argument === "--windows") {
      windows = true;
      continue;
    }
    if (argument === "--deadline-ns") {
      const value = argv[index++];
      if (!value || !/^\d+$/u.test(value) || BigInt(value) <= 0n) {
        throw new Error("deadline-ns must be a positive same-host monotonic timestamp");
      }
      deadlineNs = BigInt(value);
      continue;
    }
    const value =
      argument === "--timeout-ms"
        ? argv[index++]
        : argument.startsWith("--timeout-ms=")
          ? argument.slice("--timeout-ms=".length)
          : undefined;
    if (value === undefined || !/^[+-]?\d+$/u.test(value.trim())) {
      throw new Error(
        "invalid wrapper arguments; use [--windows] --timeout-ms N -- exec VM COMMAND...",
      );
    }
    timeoutMs = Number(value);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeout-ms must be between 1 and ${MAX_TIMEOUT_MS}`);
  }
  return { timeoutMs, deadlineNs, windows, args: argv.slice(index), help: false };
}

export function verifiedSdkExitCodeParameter(windows: boolean): number | undefined {
  if (process.platform !== "darwin" || process.arch !== "arm64") return undefined;
  // Match shutil.which: empty PATH admits nothing; unset PATH uses Darwin's
  // confstr(_CS_PATH), not the working directory.
  const searchPath = process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin";
  if (!searchPath) return undefined;
  const cwd = process.cwd();
  const selected = searchPath
    .split(path.delimiter)
    .map(
      (directory) =>
        `${path.isAbsolute(directory) ? directory : `${cwd}/${directory || "."}`}/prlctl`,
    )
    .find((candidate) => {
      try {
        accessSync(candidate, constants.X_OK);
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
  if (selected === undefined) return undefined;
  try {
    const resolved = realpathSync.native(selected);
    if (resolved !== `${APP}/MacOS/prlctl` && resolved !== `${APP}/MacOS/parallels_wrapper`) {
      return undefined;
    }
    const digest = createHash("sha256")
      .update(readFileSync(`${APP}/MacOS/prlctl`))
      .digest("hex");
    return CLI_EXIT_CODE_PARAMETERS[digest]?.[windows ? "windows" : "posix"];
  } catch {
    return undefined;
  }
}

async function executeVendor(args: string[]): Promise<number> {
  const { runManagedCommand } = await import("../../lib/managed-child-process.mts");
  let terminalSignal: NodeJS.Signals | undefined;
  const code = await runManagedCommand({
    bin: "prlctl",
    args,
    stdio: "inherit",
    shell: false,
    requireProcessTreeExit: process.platform !== "win32",
    signalKillGraceMs: 0,
    onSignal(signal) {
      terminalSignal ??= signal;
    },
    onReady(child) {
      child.once("exit", (_code, signal) => {
        terminalSignal ??= signal ?? undefined;
      });
    },
  });
  // Node 24 cannot catch execve failures. The standalone vendor route owns a
  // child, joins it, then preserves its terminal signal instead of returning 0.
  if (terminalSignal && process.platform !== "win32") process.kill(process.pid, terminalSignal);
  return code;
}

export async function executeSdk(binary: string, args: string[]): Promise<number> {
  // The host supervisor already owns this group. A detached SDK child could
  // survive its 100 ms stop, while SIGINT cleanup needs the native client's budget.
  const child = spawn(binary, args, { stdio: "inherit", shell: false, detached: false });
  let interruptedBy: NodeJS.Signals | undefined;
  const handlers = (["SIGHUP", "SIGINT", "SIGTERM"] as const).map((signal) => {
    const handler = () => {
      interruptedBy ??= signal;
      child.kill(signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  let result: { code: number | null; signal: NodeJS.Signals | null };
  try {
    result = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
  // A signal can arrive after native exit but before inherited streams close.
  // Keep it latched so successful cleanup cannot turn cancellation into success.
  const signal = result.signal ?? interruptedBy;
  if (signal === "SIGINT" && !result.signal) {
    if (result.code !== 130) {
      console.error("[parallels-exec] interrupted\n[parallels-exec] FAILED (exit 130)");
    }
    return 130;
  }
  if (signal) process.kill(process.pid, signal);
  return result.code ?? 125;
}

async function nativeClient(remaining: () => number): Promise<string> {
  const source = fileURLToPath(new URL("./parallels-exec.cpp", import.meta.url));
  const flags = ["-std=c++17", "-O2"];
  const digest = createHash("sha256")
    .update(readFileSync(source))
    .update(JSON.stringify([process.arch, flags]))
    .digest("hex");
  const root = path.join(
    process.env.OPENCLAW_PARALLELS_ARTIFACT_ROOT ??
      fileURLToPath(new URL("../../../.artifacts/parallels", import.meta.url)),
    "native",
  );
  const binary = path.join(root, `parallels-exec-${digest}`);
  const { hasUnjoinedWork, runManagedCommand } =
    await import("../../lib/managed-child-process.mts");
  let cached = false;
  try {
    accessSync(binary, constants.X_OK);
    cached = statSync(binary).isFile();
  } catch {}
  if (cached) {
    try {
      // Execute only the client's SDK-free check before trusting a cached build.
      // A failed, joined check rebuilds the artifact before any guest request.
      const code = await runManagedCommand({
        bin: binary,
        args: ["--self-check"],
        shell: false,
        stdio: "ignore",
        timeoutMs: Math.min(5000, remaining()),
        timeoutKillGraceMs: 0,
        signalKillGraceMs: 0,
        requireProcessTreeExit: true,
      });
      if (code === 0) return binary;
      if (code === 129 || code === 130 || code === 143) throw new BuildError(code);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        hasUnjoinedWork(error) ||
        !["ENOENT", "ENOEXEC", "EACCES", "ETIMEDOUT"].includes(code ?? "")
      )
        throw error;
    }
  }
  remaining();
  mkdirSync(root, { recursive: true });
  const build = mkdtempSync(path.join(root, "build-"));
  let joined = true;
  try {
    const output = path.join(build, "parallels-exec");
    const code = await runManagedCommand({
      bin: "xcrun",
      args: ["clang++", ...flags, source, "-o", output],
      stdio: ["ignore", "ignore", "inherit"],
      timeoutMs: Math.min(60_000, remaining()),
      // The outer host supervisor kills this wrapper after 100 ms. Join the
      // detached compiler immediately so it cannot outlive that stop window.
      timeoutKillGraceMs: 0,
      signalKillGraceMs: 0,
      requireProcessTreeExit: true,
    });
    if (code !== 0) throw new BuildError(code);
    renameSync(output, binary);
    return binary;
  } catch (error) {
    joined = !hasUnjoinedWork(error);
    if (!joined) console.error(`[parallels-exec] native build retained at ${build}`);
    throw error;
  } finally {
    if (joined) rmSync(build, { recursive: true, force: true });
  }
}

export async function main(argv: string[]): Promise<number> {
  try {
    const input = parseWrapperArgs(argv);
    if (input.help) {
      console.log(
        "Usage: parallels-exec.ts [--timeout-ms N] [--windows] -- exec VM [--current-user] COMMAND...",
      );
      return 0;
    }
    const deadline =
      input.deadlineNs ?? process.hrtime.bigint() + BigInt(input.timeoutMs) * 1_000_000n;
    const remaining = () => {
      const value = deadline - process.hrtime.bigint();
      if (value <= 0n) throw new Error("SDK command budget exhausted");
      return Math.min(Number((value + 999_999n) / 1_000_000n), MAX_TIMEOUT_MS);
    };
    remaining();
    const parameter = verifiedSdkExitCodeParameter(input.windows);
    if (input.deadlineNs !== undefined) remaining();
    if (parameter === undefined) return await executeVendor(input.args);
    const binary = await nativeClient(remaining);
    remaining();
    return await executeSdk(binary, [
      `${APP}/Frameworks/ParallelsVirtualizationSDK.framework/Versions/11/libprl_sdk.11.dylib`,
      String(parameter),
      String(deadline),
      input.windows ? "windows" : "posix",
      ...input.args,
    ]);
  } catch (error) {
    const code = error instanceof BuildError ? error.exitCode : 125;
    console.error(`[parallels-exec] ${error instanceof Error ? error.message : String(error)}`);
    console.error(`[parallels-exec] FAILED (exit ${code})`);
    return code;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
