import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { carryShellScript, SHELL_SCRIPT_ENV } from "./shell-script-carrier.js";

const isWin = process.platform === "win32";
const describeNonWin = isWin ? describe.skip : describe;

const runCarried = (script: string) => {
  const env: Record<string, string | undefined> = { PATH: process.env.PATH };
  const wrapped = carryShellScript("/bin/bash", script, env);
  return {
    env,
    wrapped,
    run: spawnSync("/bin/bash", ["-c", wrapped], { env, encoding: "utf8" }),
  };
};

describeNonWin("carryShellScript", () => {
  it("returns the script unchanged for non-POSIX shells", () => {
    const env: Record<string, string | undefined> = {};
    expect(carryShellScript("cmd.exe", "echo hi", env)).toBe("echo hi");
    expect(env[SHELL_SCRIPT_ENV]).toBeUndefined();
  });

  it("carries the script via the environment and unsets it before eval", () => {
    const { env, run } = runCarried("echo hi; exit 5");
    expect(env[SHELL_SCRIPT_ENV]).toBe("echo hi; exit 5");
    expect(run.stdout).toBe("hi\n");
    expect(run.status).toBe(5);
  });

  it("keeps the script's environment view clean of the carrier variable", () => {
    const { run } = runCarried('env | grep -c "^OPENCLAW_EXEC_SCRIPT="; exit 0');
    expect(run.stdout).toBe("0\n");
  });

  it("preserves a caller's variable named script", () => {
    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      script: "deploy.sh",
    };
    const wrapped = carryShellScript("/bin/bash", 'printf "%s\\n" "$script"; exit 0', env);
    const run = spawnSync("/bin/bash", ["-c", wrapped], { env, encoding: "utf8" });
    expect(run.stdout).toBe("deploy.sh\n");
  });

  it("does not leak the carrier variable to the command environment", () => {
    const { run } = runCarried('env | grep -c "^OPENCLAW_EXEC_SCRIPT_CARRIER="; exit 0');
    expect(run.stdout).toBe("0\n");
  });

  it("starts the command with zero positional arguments", () => {
    const { run } = runCarried('printf "%s\\n" "$#"; exit 0');
    expect(run.stdout).toBe("0\n");
  });

  it("does not pass the script via positional arguments to the command", () => {
    const { run } = runCarried('printf "%s\\n" "$1"; exit 0');
    expect(run.stdout).toBe("\n");
  });

  it("preserves a caller's OPENCLAW_EXEC_SCRIPT_CARRIER value", () => {
    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      OPENCLAW_EXEC_SCRIPT_CARRIER: "deploy.sh",
    };
    const wrapped = carryShellScript(
      "/bin/bash",
      'printf "%s\\n" "$OPENCLAW_EXEC_SCRIPT_CARRIER"; exit 0',
      env,
    );
    const run = spawnSync("/bin/bash", ["-c", wrapped], { env, encoding: "utf8" });
    expect(run.stdout).toBe("deploy.sh\n");
  });

  it("reports the script's own syntax error without the carrier prefix", () => {
    const { run } = runCarried("echo hello<");
    expect(run.stderr).toContain("`echo hello<'");
    expect(run.stderr).not.toContain(SHELL_SCRIPT_ENV);
    expect(run.status).toBe(2);
  });
});
