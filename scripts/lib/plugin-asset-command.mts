import { runManagedCommand } from "./managed-child-process.mts";

const PLUGIN_ASSET_HOOK_TIMEOUT_MS = 600_000;

export async function runPluginAssetCommand(params: {
  command: string;
  uiBuildTmp?: string;
  cwd: string;
  pluginId: string;
  phase: "build" | "copy" | "package";
}): Promise<number> {
  const { TSX_TSCONFIG_PATH: _toolingTsconfig, ...env } = process.env;
  delete env.OPENCLAW_BUNDLED_UI_BUILD_TMP;
  if (params.uiBuildTmp) {
    env.OPENCLAW_BUNDLED_UI_BUILD_TMP = params.uiBuildTmp;
  }
  try {
    return await runManagedCommand({
      bin: params.command,
      cwd: params.cwd,
      env,
      shell: true,
      stdio: ["inherit", 2, "inherit"],
      timeoutMs: PLUGIN_ASSET_HOOK_TIMEOUT_MS,
      requireProcessTreeExit: process.platform !== "win32",
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT") {
      throw Object.assign(
        new Error(
          `Plugin asset ${params.phase} hook timed out after ${PLUGIN_ASSET_HOOK_TIMEOUT_MS}ms: ${params.pluginId}`,
          { cause: error },
        ),
        { code: "ETIMEDOUT" },
      );
    }
    throw error;
  }
}
