import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

export async function importFixtureHistory(
  root: string,
  source: string,
  env: NodeJS.ProcessEnv,
  records: Iterable<string>,
) {
  const logPath = path.join(root, "fast-import.log");
  const log = openSync(logPath, "w");
  try {
    const child = spawn("git", ["-C", source, "fast-import", "--quiet"], {
      env,
      stdio: ["pipe", log, log],
    });
    const [input, exit] = await Promise.allSettled([
      // Numeric log descriptors select the nullable spawn overload. Stdin is explicitly piped.
      pipeline(records, child.stdin!),
      once(child, "close"),
    ]);
    if (exit.status === "rejected") {
      throw exit.reason;
    }
    const [code, signal] = exit.value;
    if (code !== 0) {
      throw new Error(`fast-import failed (${signal ?? code}); inspect ${logPath}`);
    }
    if (input.status === "rejected") {
      throw input.reason;
    }
  } finally {
    closeSync(log);
  }
}

export function fixtureFileUrl(source: string) {
  const fetchUrl = pathToFileURL(source);
  if (process.platform !== "win32") {
    fetchUrl.pathname = fetchUrl.pathname.replace(
      /[^a-zA-Z0-9%/_.~-]/gu,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  }
  return fetchUrl.href;
}
