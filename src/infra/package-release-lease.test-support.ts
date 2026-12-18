import { spawn } from "node:child_process";
import { once } from "node:events";
import { createNodeEvalArgs, resolveTestNodeExecPath } from "../test-utils/node-process.js";

export async function startPackageReleaseLeaseHolder(
  runningRoot: string,
): Promise<() => Promise<void>> {
  const args = createNodeEvalArgs(
    `
      import { holdPackageReleaseLease } from ${JSON.stringify(new URL("./package-release-lease.ts", import.meta.url).href)};
      holdPackageReleaseLease(process.argv[1]);
      process.stdin.resume();
      process.stdout.write("1");
    `,
    { imports: [new URL("../../scripts/tsx.mjs", import.meta.url).href] },
  );
  const child = spawn(resolveTestNodeExecPath(), [...args, runningRoot], {
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  const exited = once(child, "exit").then(([code, signal]) => {
    if (code !== 0) {
      throw new Error(`Package release lease holder failed (${code ?? signal})`);
    }
  });
  const stop = async () => {
    child.stdin.end();
    await exited;
  };
  try {
    await Promise.race([
      once(child.stdout, "data").then(([ready]) => {
        if (String(ready) !== "1") {
          throw new Error("Unexpected package release lease holder output");
        }
      }),
      exited.then(() => {
        throw new Error("Package release lease holder exited before reporting ready");
      }),
    ]);
    return stop;
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}
