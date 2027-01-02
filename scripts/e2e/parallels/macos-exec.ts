import { fileURLToPath } from "node:url";
import { clampTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { run, warn } from "./host-command.ts";
import type { CommandResult, RunOptions } from "./types.ts";

export function resolveMacosPrlctlInvocation(
  command: string,
  args: string[],
  timeoutMs?: number,
  windows = false,
  monotonicDeadlineNs?: bigint,
): { command: string; args: string[] } {
  if (
    command !== "prlctl" ||
    args[0] !== "exec" ||
    process.platform !== "darwin" ||
    process.arch !== "arm64"
  ) {
    return { command, args };
  }
  const timeoutArgs =
    timeoutMs === undefined ? [] : ["--timeout-ms", String(clampTimerTimeoutMs(timeoutMs) ?? 1)];
  return {
    command: process.execPath,
    args: [
      fileURLToPath(new URL("./parallels-exec.ts", import.meta.url)),
      ...timeoutArgs,
      ...(monotonicDeadlineNs === undefined ? [] : ["--deadline-ns", String(monotonicDeadlineNs)]),
      ...(windows ? ["--windows"] : []),
      "--",
      ...args,
    ],
  };
}

const VENDOR_TRANSPORT = 42;

function commandDeadline(options: RunOptions): bigint | undefined {
  return (
    options.monotonicDeadlineNs ??
    (options.timeoutMs === undefined
      ? undefined
      : process.hrtime.bigint() + BigInt(clampTimerTimeoutMs(options.timeoutMs) ?? 1) * 1_000_000n)
  );
}

function remainingMilliseconds(deadline: bigint): number {
  return Number((deadline - process.hrtime.bigint() + 999_999n) / 1_000_000n);
}

function runGuestHostCommand(
  command: string,
  args: string[],
  options: RunOptions,
  windows: boolean,
): { result: CommandResult; usesSdk: boolean; deadline?: bigint } {
  const invocation = resolveMacosPrlctlInvocation(command, args, options.timeoutMs, windows);
  if (invocation.command === command) {
    return { result: run(command, args, options), usesSdk: false };
  }
  const deadline = commandDeadline(options);
  const bounded = deadline === undefined ? options : { ...options, monotonicDeadlineNs: deadline };
  // PATH lookup and hashing can block on a mount. Probe under the existing host
  // supervisor, then charge that work to the same command budget before launch.
  const client = new URL("./parallels-exec.ts", import.meta.url).href;
  const probe = run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { verifiedSdkExitCodeParameter } = await import(${JSON.stringify(client)}); process.exitCode = verifiedSdkExitCodeParameter(process.argv[1] === "windows") === undefined ? ${VENDOR_TRANSPORT} : 0;`,
      windows ? "windows" : "posix",
    ],
    { ...bounded, input: undefined, check: false },
  );
  const remaining = deadline === undefined ? undefined : remainingMilliseconds(deadline);
  const failure =
    probe.status !== 0 && probe.status !== VENDOR_TRANSPORT
      ? probe
      : remaining !== undefined && remaining <= 0
        ? {
            status: 124,
            stdout: "",
            stderr: "Parallels transport admission exhausted the host command budget\n",
          }
        : undefined;
  if (failure) {
    if (options.check !== false) {
      throw Object.assign(
        new Error(
          `Parallels transport admission failed (exit ${failure.status}): ${failure.stderr.trim()}`,
        ),
        {
          code: failure.status === 124 ? "ETIMEDOUT" : "PARALLELS_TRANSPORT_ADMISSION_FAILED",
        },
      );
    }
    return { result: failure, usesSdk: false };
  }
  const usesSdk = probe.status === 0;
  const selected = usesSdk
    ? resolveMacosPrlctlInvocation(command, args, remaining, windows, deadline)
    : { command, args };
  try {
    return {
      result: run(selected.command, selected.args, { ...bounded, timeoutMs: remaining }),
      usesSdk,
      deadline,
    };
  } catch (error) {
    // Direct dispatch keeps vendor PID/stdio semantics, while the old bridge
    // exposed these launch failures as status 125 to check:false callers.
    if (
      usesSdk ||
      options.check !== false ||
      !["ENOENT", "ENOEXEC", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      throw error;
    return {
      usesSdk: false,
      result: {
        status: 125,
        stdout: "",
        stderr: `[parallels-exec] ${(error as Error).message}\n[parallels-exec] FAILED (exit 125)\n`,
      },
    };
  }
}

export function runMacosHostCommand(
  command: string,
  args: string[],
  options: RunOptions = {},
): CommandResult {
  return runGuestHostCommand(command, args, options, false).result;
}

export function runWindowsHostCommand(
  command: string,
  args: string[],
  options: RunOptions = {},
): CommandResult {
  const budgetMs = options.timeoutMs ?? 0;
  const initial = runGuestHostCommand(command, args, options, true);
  const deadline = initial.deadline;
  const bounded = deadline === undefined ? options : { ...options, monotonicDeadlineNs: deadline };
  let result = initial.result;
  const programIndex = args[2] === "--current-user" ? 3 : 2;
  const canRetryStartup =
    command === "prlctl" &&
    initial.usesSdk &&
    args[0] === "exec" &&
    args[programIndex] === "powershell.exe" &&
    args.includes("-EncodedCommand") &&
    options.check === false &&
    Number.isFinite(budgetMs) &&
    budgetMs > 0;
  if (!canRetryStartup) {
    return result;
  }
  for (
    let attempt = 1;
    attempt < 5 &&
    result.status === 255 &&
    /^\[parallels-exec\] Windows guest exit code 0xc0000142\r?$/mu.test(result.stderr);
    attempt++
  ) {
    if (deadline === undefined || remainingMilliseconds(deadline) <= 3000) {
      break;
    }
    warn(`Windows PowerShell DLL initialization failed; startup retry ${attempt}/4`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    const timeoutMs = remainingMilliseconds(deadline);
    if (timeoutMs <= 0) {
      break;
    }
    result = runGuestHostCommand(command, args, { ...bounded, timeoutMs }, true).result;
  }
  return result;
}
