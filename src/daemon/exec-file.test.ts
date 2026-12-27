import { expect, it } from "vitest";
import { execFileUtf8 } from "./exec-file.js";

it("preserves stdoutTruncatedBytes when native command stdout exceeds 1 MiB", async () => {
  const prefix = "MALLOC_ARENA_MAX=8\n";
  const result = await execFileUtf8(process.execPath, [
    "-e",
    `process.stdout.write(${JSON.stringify(prefix)} + "x".repeat(1024 * 1024))`,
  ]);
  expect(result.termination).toBe("exit");
  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("MALLOC_ARENA_MAX=8");
  expect(result.stdoutTruncatedBytes).toBe(Buffer.byteLength(prefix));
});

it("omits stdoutTruncatedBytes when native command stdout fits within 1 MiB", async () => {
  const result = await execFileUtf8(process.execPath, [
    "-e",
    'process.stdout.write("MALLOC_ARENA_MAX=8\\n")',
  ]);
  expect(result).toEqual({
    stdout: "MALLOC_ARENA_MAX=8\n",
    stderr: "",
    code: 0,
    termination: "exit",
  });
});
