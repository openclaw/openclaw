import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// setpriv execs in place. Mantis still owns the actual worker PID, its pipes
// and exit signal; the kernel also ends that worker if the controller exits.
export function telegramProofChild<T extends { env: NodeJS.ProcessEnv }>(
  program: string,
  args: string[],
  options: T,
) {
  if (process.platform !== "linux") {
    throw new Error("Telegram proof requires a Linux controller");
  }
  return [
    "/usr/bin/setpriv",
    ["--pdeathsig", "KILL", "--", program, ...args],
    { ...options, env: { ...options.env, TELEGRAM_PROOF_PARENT_PID: String(process.pid) } },
  ] as const;
}

export function probeTelegramRuntime(skill: string) {
  return execute(
    ...telegramProofChild(process.execPath, [join(skill, "telegram-tdlib.mjs"), "--json"], {
      timeout: 30_000,
      maxBuffer: 65536,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    }),
  );
}

export function telegramUserStatus(skill: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  return execute(
    ...telegramProofChild(process.execPath, [join(skill, "user-driver.mjs"), "status", "--json"], {
      env,
      timeout: 120_000,
      maxBuffer: 65536,
      signal,
    }),
  );
}

export function spawnTelegramRecorder(
  skill: string,
  args: string[],
  deadlineUnixMs: number,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  const [program, argv, options] = telegramProofChild(
    process.execPath,
    [
      join(skill, "user-driver.mjs"),
      "record",
      "--proof-parent-pid",
      String(process.pid),
      "--proof-deadline-unix-ms",
      String(deadlineUnixMs),
      ...args,
    ],
    { env, signal },
  );
  return spawn(program, argv, { ...options, stdio: ["ignore", "pipe", "pipe"] });
}
