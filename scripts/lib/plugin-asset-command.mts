import { resolveTimeoutMs } from "../../node-runtime-env.mjs";
import { runManagedCommand } from "./managed-child-process.mts";

export async function runPluginAssetCommand(params: {
  command: string;
  cwd: string;
  pluginId: string;
  phase: "build" | "copy" | "package";
}): Promise<number> {
  const timeoutMs = resolveTimeoutMs("build.plugin.asset-hook", 600_000);
  const { TSX_TSCONFIG_PATH: _toolingTsconfig, ...env } = process.env;
  try {
    return await runManagedCommand({
      bin: params.command,
      cwd: params.cwd,
      env,
      shell: true,
      stdio: ["inherit", 2, "inherit"],
      timeoutMs,
      requireProcessTreeExit: process.platform !== "win32",
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT") {
      throw Object.assign(
        new Error(
          `Plugin asset ${params.phase} hook timed out after ${timeoutMs}ms: ${params.pluginId}`,
          { cause: error },
        ),
        { code: "ETIMEDOUT" },
      );
    }
    throw error;
  }
}
