import { execFile, execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { nodeRuntimePathEntries } from "../../node-runtime-env.mjs";
import { isSupportedOpenClawNodeVersion } from "../../node-version.mjs";
import {
  createRuntimeProcessScriptFile,
  createRuntimeProcessScriptFileAsync,
} from "../../runtime-process-scripts.generated.mjs";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";

const getNodeRuntimeProbeTimeoutMs = () =>
  resolveTimeoutMs("infra.node-runtime-executable.node-runtime-probe", 5_000);
const NODE_RUNTIME_CACHE_MAX_ENTRIES = 16;

const resolvedNodeRuntimeExecutables = new Map<string, string | null>();
const execFileAsync = promisify(execFile);

type NodeRuntimeOptions = { env?: NodeJS.ProcessEnv; requiredFlag?: string };
type AsyncNodeRuntimeOptions = NodeRuntimeOptions & { pathCommand?: boolean; deadline?: number };

function buildProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const probeEnv: NodeJS.ProcessEnv = {};
  for (const key of ["SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR"]) {
    const value = env[key];
    if (value) {
      probeEnv[key] = value;
    }
  }
  return probeEnv;
}

function buildNodeExecutableCandidates(env: NodeJS.ProcessEnv): string[] {
  const names =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
          .map((extension) => `node${extension.toLowerCase()}`)
      : ["node"];
  const candidates = nodeRuntimePathEntries(env.PATH).flatMap((directory) =>
    names.map((name) => path.join(directory, name)),
  );
  if (process.platform === "darwin") {
    candidates.push(
      "/opt/homebrew/bin/node",
      "/opt/homebrew/opt/node/bin/node",
      "/usr/local/bin/node",
      "/usr/local/opt/node/bin/node",
      "/usr/bin/node",
    );
  } else if (process.platform === "linux") {
    candidates.push("/usr/local/bin/node", "/usr/bin/node");
  }
  return [...new Set(candidates)];
}

function prepareNodeRuntimeResolution(
  options?: NodeRuntimeOptions,
  pathCommand = false,
):
  | { resolved: string | undefined }
  | {
      cacheKey: string;
      requiredFlag: string | undefined;
      candidates: string[];
      env: NodeJS.ProcessEnv;
    } {
  const env = options?.env ?? process.env;
  const requiredFlag = options?.requiredFlag;
  if (
    !pathCommand &&
    !process.versions.bun &&
    isSupportedOpenClawNodeVersion(process.versions.node) &&
    (!requiredFlag || process.allowedNodeEnvironmentFlags.has(requiredFlag))
  ) {
    return { resolved: process.execPath };
  }

  const cacheKey = [
    process.platform,
    process.versions.bun ?? process.versions.node,
    requiredFlag ?? "",
    env.PATH ?? "",
    env.PATHEXT ?? "",
    pathCommand ? "command" : "",
  ].join("\0");
  const cached = resolvedNodeRuntimeExecutables.get(cacheKey);
  if (cached !== undefined) {
    return { resolved: cached ?? undefined };
  }

  return {
    cacheKey,
    requiredFlag,
    candidates: buildNodeExecutableCandidates(env),
    env: buildProbeEnv(env),
  };
}

function recordNodeRuntimeResolution(cacheKey: string, resolved: string | undefined) {
  resolvedNodeRuntimeExecutables.set(cacheKey, resolved ?? null);
  while (resolvedNodeRuntimeExecutables.size > NODE_RUNTIME_CACHE_MAX_ENTRIES) {
    const oldest = resolvedNodeRuntimeExecutables.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    resolvedNodeRuntimeExecutables.delete(oldest);
  }
  return resolved;
}

export function resolveNodeRuntimeExecutable(options?: NodeRuntimeOptions): string | undefined {
  const resolution = prepareNodeRuntimeResolution(options);
  if (!("cacheKey" in resolution)) {
    return resolution.resolved;
  }
  const { cacheKey, requiredFlag, candidates, env } = resolution;

  const script = createRuntimeProcessScriptFile("nodeRuntimeProbe");
  let resolved: string | undefined;
  try {
    for (const candidate of candidates) {
      try {
        const nodePath = execFileSync(candidate, [fileURLToPath(script.url), requiredFlag ?? ""], {
          encoding: "utf8",
          env,
          stdio: ["ignore", "pipe", "ignore"],
          timeout: getNodeRuntimeProbeTimeoutMs(),
        }).trim();
        if (nodePath) {
          resolved = nodePath;
          break;
        }
      } catch {}
    }
  } finally {
    script.dispose();
  }

  return recordNodeRuntimeResolution(cacheKey, resolved);
}

export async function resolveNodeRuntimeExecutableAsync(
  options?: AsyncNodeRuntimeOptions,
): Promise<string | undefined> {
  const deadline = options?.deadline;
  const probeBudget = () => {
    const remaining =
      deadline === undefined ? getNodeRuntimeProbeTimeoutMs() : deadline - Date.now();
    if (remaining <= 0) {
      throw new Error("Node runtime discovery exceeded its deadline.");
    }
    return Math.min(remaining, getNodeRuntimeProbeTimeoutMs());
  };
  probeBudget();
  const resolution = prepareNodeRuntimeResolution(options, options?.pathCommand);
  if (!("cacheKey" in resolution)) {
    return resolution.resolved;
  }
  const { cacheKey, requiredFlag, candidates, env } = resolution;
  const script = await createRuntimeProcessScriptFileAsync("nodeRuntimeProbe");
  let resolved: string | undefined;
  try {
    for (const candidate of candidates) {
      const budget = probeBudget();
      try {
        const { stdout } = await execFileAsync(
          candidate,
          [fileURLToPath(script.url), requiredFlag ?? ""],
          {
            encoding: "utf8",
            env,
            ...(deadline === undefined
              ? { timeout: budget }
              : { signal: AbortSignal.timeout(budget), killSignal: "SIGKILL" }),
          },
        );
        if (stdout.trim()) {
          // Lifecycle commands look up the verified command through PATH, including symlinks.
          resolved = options?.pathCommand ? path.resolve(candidate) : stdout.trim();
          break;
        }
      } catch {}
    }
  } finally {
    await script.dispose();
  }
  probeBudget();
  return recordNodeRuntimeResolution(cacheKey, resolved);
}
