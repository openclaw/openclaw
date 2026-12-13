import { expect, it } from "vitest";
import { readCommandProcessFailure } from "./exec-result.js";
import { runCommandWithTimeout, runExec } from "./exec.js";

it.each(["one\ntwo\n", "trailing"])(
  "rejects with the original line callback error and cleanup for %j",
  async (output) => {
    const failure = new Error("line selection failed");
    const observed: string[] = [];
    const command = runCommandWithTimeout(
      [process.execPath, "-e", `process.stdout.write(${JSON.stringify(output)})`],
      {
        timeoutMs: 5_000,
        preserveOutputLine(line) {
          observed.push(line);
          throw failure;
        },
      },
    );
    await expect(command).rejects.toBe(failure);
    expect(observed).toEqual([output.split("\n")[0]]);
    expect(readCommandProcessFailure(failure)).toMatchObject({
      pid: expect.any(Number),
      cleanup: expect.any(String),
    });
  },
);

it("keeps the callback error as the cause when cleanup is read-only", async () => {
  const failure = Object.defineProperty(new Error("line selection failed"), "cleanup", {
    value: "caller-owned",
  });
  const rejected = await runCommandWithTimeout(
    [process.execPath, "-e", "process.stdout.write('tail')"],
    {
      timeoutMs: 5_000,
      preserveOutputLine() {
        throw failure;
      },
    },
  ).catch((error: unknown) => error);
  expect(rejected).toMatchObject({ cause: failure, message: failure.message, cleanup: "normal" });
  expect(readCommandProcessFailure(rejected)).toMatchObject({
    pid: expect.any(Number),
    code: 0,
    cleanup: "normal",
  });
});

it("rejects instead of reporting a byte limit when a chunk observer throws undefined", async () => {
  const command = runCommandWithTimeout([process.execPath, "-e", "console.log('chunk')"], {
    timeoutMs: 5_000,
    onOutputChunk() {
      // oxlint-disable-next-line typescript/only-throw-error -- JavaScript callbacks can throw the same value as an unset error.
      throw undefined;
    },
  });
  await expect(command).rejects.toMatchObject({
    message: "Command output observer failed",
    cleanup: expect.any(String),
  });
});

it.each([0, 7])(
  "observes both streams before settlement without changing exit %s",
  async (code) => {
    const received = { stdout: "", stderr: "" };
    let settled = false;
    const observations: boolean[] = [];
    const command = runExec(
      process.execPath,
      [
        "-e",
        `console.log('out'); console.error('err'); setTimeout(() => process.exit(${code}), 80)`,
      ],
      {
        timeoutMs: 2_000,
        logOutput: false,
        onOutputChunk: (chunk, stream) => {
          received[stream] += chunk.toString();
          observations.push(settled);
        },
      },
    );
    if (code === 0) {
      await expect(command).resolves.toEqual({ stdout: "out\n", stderr: "err\n" });
    } else {
      await expect(command).rejects.toMatchObject({
        code,
        exitCode: code,
        stdout: "out\n",
        stderr: "err\n",
      });
    }
    settled = true;
    expect(received).toEqual({ stdout: "out\n", stderr: "err\n" });
    expect(observations.length).toBeGreaterThanOrEqual(2);
    expect(observations).not.toContain(true);
  },
);

it.each([0, 7])(
  "keeps exit %s and buffered output when a diagnostic observer throws",
  async (code) => {
    const command = runExec(
      process.execPath,
      ["-e", `console.log('retained'); process.exitCode = ${code}`],
      {
        timeoutMs: 2_000,
        onOutputChunk: () => {
          throw new Error("diagnostic unavailable");
        },
      },
    );
    if (code === 0) {
      await expect(command).resolves.toEqual({ stdout: "retained\n", stderr: "" });
    } else {
      await expect(command).rejects.toMatchObject({ code, stdout: "retained\n", stderr: "" });
    }
  },
);
