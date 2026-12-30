import { setImmediate as scheduleImmediate } from "node:timers";
import { setImmediate } from "node:timers/promises";

export async function collectGarbageForTest(): Promise<void> {
  await setImmediate();
  const { Session } = await import("node:inspector/promises");
  const session = new Session();
  session.connect();
  try {
    await session.post("HeapProfiler.collectGarbage");
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ERR_INSPECTOR_COMMAND" ||
      error.message !== "Inspector error -32601: 'HeapProfiler.collectGarbage' wasn't found"
    ) {
      throw error;
    }
    const bun = (globalThis as typeof globalThis & { Bun?: { gc(force: boolean): void } }).Bun;
    if (typeof bun?.gc !== "function") {
      throw error;
    }
    await new Promise<void>((resolve, reject) => {
      scheduleImmediate(() => {
        try {
          bun.gc(true);
          resolve();
        } catch (gcError) {
          reject(gcError instanceof Error ? gcError : new Error(String(gcError)));
        }
      });
    });
  } finally {
    await setImmediate();
    session.disconnect();
  }
}
