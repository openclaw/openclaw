import { fileURLToPath } from "node:url";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeCompilerArgs,
  resolveRuntimeInstallPolicyArgs,
  resolveRuntimeWorkerUrl,
  runtimeNeedsTypeScriptLoader,
} from "../infra/runtime-worker-url.js";

export function resolveWorkspaceWorkerUrl(kind: "memory" | "skills"): URL {
  return resolveRuntimeWorkerUrl(
    kind === "memory"
      ? runtimeProcessEntrypoints.workspaceMemory
      : runtimeProcessEntrypoints.workspaceSkills,
  );
}

export function resolveWorkspaceWorkerExecArgv(kind: "memory" | "skills"): string[] {
  if (
    !runtimeNeedsTypeScriptLoader(fileURLToPath(resolveWorkspaceWorkerUrl(kind))) &&
    !runtimeNeedsTypeScriptLoader(fileURLToPath(import.meta.url))
  ) {
    return resolveRuntimeInstallPolicyArgs();
  }
  const register =
    "import { register } from " +
    JSON.stringify(import.meta.resolve("tsx/esm/api")) +
    "; register({ tsconfig: " +
    JSON.stringify(fileURLToPath(new URL("../../tsconfig.json", import.meta.url))) +
    " });";
  return ["--import", `data:text/javascript,${encodeURIComponent(register)}`];
}

/** Worker threads share V8 flags; only the child process takes the parent's compiler policy. */
export function resolveWorkspaceWorkerArgv(kind: "memory" | "skills"): string[] {
  return [
    ...resolveRuntimeCompilerArgs(),
    ...resolveWorkspaceWorkerExecArgv(kind),
    fileURLToPath(resolveWorkspaceWorkerUrl(kind)),
  ];
}

export async function readWorkspaceSkillResources(
  ...args: Parameters<typeof import("../skills/runtime/resources.js").readSkillResourceFiles>
) {
  const { readSkillResourceFiles } = await import("../skills/runtime/resources.js");
  return readSkillResourceFiles(...args);
}
