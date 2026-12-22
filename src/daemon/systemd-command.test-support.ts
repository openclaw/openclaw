import { expect } from "vitest";
import type { ExecResult } from "./exec-file.js";
import { nativeExit } from "./systemd-exec.test-support.js";
type ExecFileMock = typeof import("./exec-file.js").execFileUtf8;
export function expectUserCommand(args: string[], ...command: string[]) {
  expect(args).toEqual(["--user", ...command]);
}

export function expectMachineCommand(args: string[], user: string, ...command: string[]) {
  expect(args).toEqual(["--machine", `${user}@`, "--user", ...command]);
}

export const userCommand = (...command: string[]): ExecFileMock =>
  userResult(nativeExit(), ...command);

export function machineCommand(user: string, ...command: string[]): ExecFileMock {
  return nativeResult(["--machine", `${user}@`, "--user", ...command]);
}

export function userResult(output: ExecResult, ...command: string[]): ExecFileMock {
  return nativeResult(["--user", ...command], output);
}

export function nativeResult(command: string[], output: ExecResult = nativeExit()): ExecFileMock {
  return async (_cmd, args) => {
    expect(args).toEqual(command);
    return output;
  };
}

export function userFailure(detail: string, ...command: string[]): ExecFileMock {
  return userResult(failure(detail), ...command);
}

export function failure(
  stderr: string,
  fields: Partial<Omit<ExecResult, "stderr">> = {},
): ExecResult {
  return { ...nativeExit("", stderr, 1), ...fields };
}
