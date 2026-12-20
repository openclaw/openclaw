import fs, { existsSync, readFileSync } from "node:fs";
import { isPidAlive } from "../../src/shared/pid-alive.js";

export { isPidAlive as isProcessAlive };

type AbortEventPolicy = "recheck" | "reject";

function waitForObservation<T>(
  observe: () => T | undefined,
  signal: AbortSignal,
  diagnostic: string,
  delay?: (ms: number) => Promise<unknown>,
  abortEventPolicy: AbortEventPolicy = "recheck",
): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error instanceof Error ? error : new Error(diagnostic, { cause: error }));
    };
    const abort = () => fail(new Error(diagnostic, { cause: signal.reason }));
    function check() {
      if (settled) {
        return;
      }
      try {
        const value = observe();
        if (value !== undefined) {
          cleanup();
          resolve(value);
        } else if (signal.aborted) {
          abort();
        } else if (delay) {
          void delay(5).then(check, fail);
        } else {
          timer = setTimeout(check, 5);
        }
      } catch (error) {
        fail(error);
      }
    }
    const onAbort = abortEventPolicy === "reject" ? abort : check;
    signal.addEventListener("abort", onAbort, { once: true });
    check();
  });
}

export async function waitForFile(filePath: string, signal: AbortSignal): Promise<void> {
  await waitForObservation(
    () => (existsSync(filePath) ? true : undefined),
    signal,
    `aborted waiting for ${filePath}`,
  );
}

export function waitForPidFile(
  filePath: string,
  signal: AbortSignal,
  delay?: (ms: number) => Promise<unknown>,
): Promise<number> {
  return waitForObservation(
    () => {
      if (existsSync(filePath)) {
        const pidText = readFileSync(filePath, "utf8").trim();
        if (/^\d+$/u.test(pidText)) {
          const pid = Number(pidText);
          if (Number.isSafeInteger(pid) && pid > 0) {
            return pid;
          }
        }
      }
      return undefined;
    },
    signal,
    `aborted waiting for pid in ${filePath}`,
    delay,
  );
}

export async function waitForDead(
  pid: number,
  signal: AbortSignal,
  abortEventPolicy: AbortEventPolicy = "recheck",
): Promise<void> {
  await waitForObservation(
    () => (!isPidAlive(pid) ? true : undefined),
    signal,
    `process still alive: ${pid}`,
    undefined,
    abortEventPolicy,
  );
}

export function waitForFixtureFile(
  filename: string,
  completion: Promise<unknown>,
  expected?: string,
) {
  return new Promise<void>((resolve, reject) => {
    const matches = () =>
      fs.existsSync(filename) &&
      fs.statSync(filename).size > 0 &&
      (expected === undefined || fs.readFileSync(filename, "utf8") === expected);
    const check = () => {
      if (matches()) {
        clearInterval(poll);
        resolve();
      }
    };
    const poll = setInterval(check, 50);
    void completion.then(
      () => {
        clearInterval(poll);
        if (matches()) {
          resolve();
        } else {
          reject(new Error(`Child exited before writing ${filename}`));
        }
      },
      (error: unknown) => {
        clearInterval(poll);
        reject(new Error(`Child failed before writing ${filename}`, { cause: error }));
      },
    );
    check();
  });
}
