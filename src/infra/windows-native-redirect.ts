import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getWindowsNativeRedirectStartup } from "../../cli-invocation.mjs";
import { CLI_PARENT_BOUND_PRELOAD } from "../../cli-parent-lifetime.mjs";

export type NativeRedirectStage = "native-roots" | "native-layout" | "native-startup-import";

export function resolveWindowsNativeRedirect(
  derivedAppRoot: string,
  skipNativeRedirect: (stage: NativeRedirectStage) => undefined = () => undefined,
) {
  const startup = getWindowsNativeRedirectStartup();
  if (!startup || (!startup.appRoot && !startup.stagedRoot)) {
    return undefined;
  }
  const { appRoot, stagedRoot, execArgv } = startup;
  if (!appRoot || !stagedRoot || !path.isAbsolute(appRoot) || !path.isAbsolute(stagedRoot)) {
    return skipNativeRedirect("native-roots");
  }
  const preloadPath = (root: string) => path.join(root, "..", "node", "native-redirect.mjs");
  try {
    const realAppRoot = realpathSync.native(derivedAppRoot);
    if (
      path.basename(realAppRoot).toLowerCase() !== "app" ||
      realpathSync.native(appRoot) !== realAppRoot
    ) {
      return skipNativeRedirect("native-roots");
    }
    let offset = execArgv[0] === "--import" && execArgv[1] === CLI_PARENT_BOUND_PRELOAD ? 2 : 0;
    if (/^--stack[-_]size=\d+$/u.test(execArgv[offset] ?? "")) {
      offset++;
    }
    if (execArgv[offset] === "--import" && execArgv[offset + 1] === CLI_PARENT_BOUND_PRELOAD) {
      offset += 2;
    }
    const option = execArgv[offset];
    const operand =
      option === "--import" ? execArgv[offset + 1] : option?.match(/^--import=(.+)$/u)?.[1];
    const expectedPreload = preloadPath(realAppRoot);
    if (!operand || operand.includes("?") || operand.includes("#")) {
      return skipNativeRedirect("native-startup-import");
    }
    const operandPath = fileURLToPath(operand);
    const allowed = [preloadPath(appRoot), expectedPreload];
    if (!allowed.some((file) => path.resolve(file).toLowerCase() === operandPath.toLowerCase())) {
      return skipNativeRedirect("native-startup-import");
    }
    if (realpathSync.native(operandPath) !== expectedPreload) {
      return skipNativeRedirect("native-layout");
    }
    return { preload: pathToFileURL(expectedPreload).href, appRoot, stagedRoot };
  } catch {
    return skipNativeRedirect("native-layout");
  }
}
