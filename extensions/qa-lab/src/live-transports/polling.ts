import fs from "node:fs/promises";
import { sleep } from "openclaw/plugin-sdk/runtime-env";

type PollFn<T> = (startedAt: number) => Promise<T | undefined>;
type TimeoutMsg = string | (() => string);

export async function pollUntil<T>(
  ms: number,
  step: number,
  poll: PollFn<T>,
  msg: TimeoutMsg,
): Promise<T>;
export async function pollUntil<T>(
  ms: number,
  step: number,
  poll: PollFn<T>,
): Promise<T | undefined>;
export async function pollUntil<T>(ms: number, step: number, poll: PollFn<T>, msg?: TimeoutMsg) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < ms) {
    const result = await poll(startedAt);
    if (result !== undefined) {
      return result;
    }
    await sleep(step);
  }
  if (msg !== undefined) {
    throw new Error(typeof msg === "function" ? msg() : msg);
  }
  return undefined;
}

export async function pollJsonFile<T>(
  filePath: string,
  ms: number,
  step: number,
  parse: (value: unknown) => T,
  msg: string,
  beforeRead?: () => Promise<void>,
): Promise<T> {
  return pollUntil(
    ms,
    step,
    async () => {
      try {
        await beforeRead?.();
        return parse(JSON.parse(await fs.readFile(filePath, "utf8")));
      } catch (error) {
        // SAFETY: fs error object inspected only for ENOENT code
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return undefined;
        }
        throw error;
      }
    },
    msg,
  );
}

export async function pollDuring(
  ms: number,
  step: number,
  poll: () => Promise<void>,
  runAtEnd = false,
) {
  const startedAt = Date.now();
  for (;;) {
    if (!runAtEnd && Date.now() - startedAt >= ms) {
      return;
    }
    await poll();
    const remaining = ms - (Date.now() - startedAt);
    if (remaining <= 0) {
      return;
    }
    await sleep(Math.min(step, remaining));
  }
}
