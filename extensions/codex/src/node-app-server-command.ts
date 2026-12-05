/** Exact command identity fences a placement to its enrolled model configuration. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveCodexWorkerAuthHelper } from "openclaw/plugin-sdk/node-host";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";

const PREFIX = "codex.app-server.stdio.v1";

/** Relocation does not change identity; helper name, config and executable bytes do. */
export function deriveCodexWorkerConfigurationVersion(
  configToml: string,
  helperPath: string,
  helperScript: string,
): string {
  if (configToml.split(helperPath).length !== 2) {
    throw new Error("Worker Codex helper path is missing or ambiguous");
  }
  return createHash("sha256")
    .update(
      JSON.stringify([
        "codex-worker-provisioning-v1",
        configToml.replace(helperPath, path.basename(helperPath)),
        helperScript,
      ]),
    )
    .digest("hex");
}

function readPrivateSource(file: string): string {
  const stat = fs.lstatSync(file);
  if (
    !stat.isFile() ||
    stat.size < 1 ||
    stat.size > 16 * 1024 ||
    (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
  ) {
    throw new Error("Worker Codex bundle requires private bounded regular files");
  }
  const bytes = fs.readFileSync(file);
  if (bytes.length < 1 || bytes.length > 16 * 1024) {
    throw new Error("Worker Codex bundle exceeds its size limit");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Operator-owned worker inputs only; never the Gateway's CODEX_HOME or credentials. */
export function readCodexWorkerProvisioningBundle(env: NodeJS.ProcessEnv = process.env) {
  const directory = path.join(resolveStateDir(env), "worker-provisioning", "codex");
  try {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) {
      return undefined;
    }
    if (
      !stat.isDirectory() ||
      fs.realpathSync(directory) !== directory ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    ) {
      throw new Error("Unsafe bundle directory");
    }
    const configToml = readPrivateSource(path.join(directory, "config.toml"));
    const helperPath = resolveCodexWorkerAuthHelper(configToml, directory);
    const helperScript = readPrivateSource(helperPath);
    return {
      configToml,
      helperScript,
      helperPath,
      configVersion: deriveCodexWorkerConfigurationVersion(configToml, helperPath, helperScript),
    };
  } catch {
    // Parser/file details may contain private inputs; only the action crosses this boundary.
    throw new Error(
      "Worker Codex provisioning bundle is invalid or unavailable; check its private config.toml and auth helper",
    );
  }
}

export function resolveCodexWorkerAppServerCommand(
  env: NodeJS.ProcessEnv = process.env,
  required = false,
): string {
  let enrolled: string | undefined;
  const versionPath = path.join(resolveStateDir(env), "codex-runtime", "version");
  try {
    if (fs.lstatSync(versionPath, { throwIfNoEntry: false })) {
      enrolled = readPrivateSource(versionPath);
    }
  } catch {
    throw new Error("Worker Codex enrolled configuration version is unavailable");
  }
  const configured = readCodexWorkerProvisioningBundle(env)?.configVersion;
  const version = enrolled ?? configured;
  if (!version) {
    if (required) {
      throw new Error("Worker Codex configuration version is unavailable");
    }
    return PREFIX;
  }
  if (!/^[a-f0-9]{64}$/.test(version) || (enrolled && configured && enrolled !== configured)) {
    throw new Error("Worker Codex configuration version is invalid or mismatched");
  }
  return PREFIX + "." + version;
}
