import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  finalizeManagedChild,
  loadManagedChildSpawner,
} from "../../scripts/lib/managed-child-process.mts";

/**
 * Read the probe's persisted native history through Codex's own stdio API. The
 * Gateway owns a separate process, so its in-memory plugin client is not a test
 * surface. Never resume a thread here: the Gateway remains its sole writer.
 */
export async function withCodexNativeThreadReader(
  params: {
    command: string;
    args: string[];
    codexHome: string;
    stateDir: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    requestTimeoutMs: number;
  },
  run: (readNativeThread: (threadId: string) => Promise<unknown>) => Promise<void>,
): Promise<void> {
  // Fail closed before spawning if this is not the existing probe-owned home.
  const [codexHome, stateDir] = await Promise.all([
    fs.realpath(params.codexHome),
    fs.realpath(params.stateDir),
  ]);
  const relativeHome = path.relative(stateDir, codexHome);
  if (!relativeHome || relativeHome.startsWith("..") || path.isAbsolute(relativeHome)) {
    throw new Error("Native history reader requires the probe-owned Codex home.");
  }
  const spawn = await loadManagedChildSpawner();
  const child = spawn(params.command, params.args, {
    cwd: params.cwd,
    // No login or model request: read the same native store without borrowing auth.
    env: {
      ...params.env,
      CODEX_HOME: codexHome,
      CODEX_API_KEY: undefined,
      OPENAI_API_KEY: undefined,
    },
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure ??= error;
    for (const request of pending.values()) {
      request.reject(failure);
    }
    pending.clear();
  };
  child.on("error", fail);
  child.on("exit", (code, signal) => {
    fail(
      new Error(`Native history reader exited (code=${String(code)}, signal=${String(signal)}).`),
    );
  });
  if (!child.stdin || !child.stdout || !child.stderr) {
    await finalizeManagedChild(child, "SIGTERM", {
      platform: process.platform,
      runTaskkill: spawnSync,
    });
    throw new Error("Native history reader requires piped stdio.");
  }
  const { stdin, stdout, stderr } = child;
  stdin.on("error", fail);
  stdout.on("error", fail);
  stderr.on("error", fail);
  stderr.resume();
  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    try {
      const message = asOptionalRecord(JSON.parse(line));
      if (!message || typeof message.id !== "string") {
        return; // Native notifications have no request ID.
      }
      const request = pending.get(message.id);
      if (!request) {
        return;
      }
      pending.delete(message.id);
      const error = asOptionalRecord(message.error);
      if (error) {
        request.reject(new Error(`Native history request failed: ${JSON.stringify(error)}`));
      } else if (Object.hasOwn(message, "result")) {
        request.resolve(message.result);
      } else {
        request.reject(new Error("Native history response omitted its result."));
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
  const request = (method: "initialize" | "thread/read", args: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Native history request timed out: ${method}`));
      }, params.requestTimeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      stdin.write(JSON.stringify({ id, method, params: args }) + "\n", (error) => {
        if (error) {
          fail(error);
        }
      });
    });
  try {
    const initialized = asOptionalRecord(
      await request("initialize", {
        clientInfo: { name: "openclaw-native-history-probe", version: "1" },
        capabilities: { experimentalApi: true },
      }),
    );
    if (
      typeof initialized?.codexHome !== "string" ||
      (await fs.realpath(initialized.codexHome)) !== codexHome
    ) {
      throw new Error("Native history reader initialized in a different Codex home.");
    }
    stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
    await run((threadId) => request("thread/read", { threadId, includeTurns: true }));
    if (failure) {
      throw failure;
    }
  } finally {
    fail(new Error("Native history reader closed."));
    try {
      await finalizeManagedChild(child, "SIGTERM", {
        platform: process.platform,
        runTaskkill: spawnSync,
      });
    } finally {
      lines.close();
    }
  }
}
