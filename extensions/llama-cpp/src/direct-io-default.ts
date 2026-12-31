import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveLlamaCppPresetPath } from "./defaults.js";
import { findManagedLlamaServerAsset, type LlamaServerAsset } from "./llama-server-assets.js";
import { CUDA_DEVICE_PATTERN, runServerCommand } from "./llama-server-install.js";
import { hasNativeLoadModeChoice } from "./llama-server-preset.js";

const LOAD_MODE_OPTION_PATTERN = /^[ \t]*(?:-[\w-]+,[ \t]*)*--load-mode[ \t]/mu;
// One entry per binary version and launch context. An entry without an answer is running.
const probes = new Map<string, { answer?: boolean }>();
// The Gateway service's signal: a probe starts only while it is live, and ends with it.
let owner: AbortSignal | undefined;

export async function startDirectIoProbe(
  provider: ModelProviderConfig,
  signal: AbortSignal,
): Promise<void> {
  owner = signal;
  const service = provider.localService;
  if (service && resolveLlamaCppPresetPath(service)) {
    await lookupDirectIoDefault({ command: service.command, localService: service });
  }
}

// llama-server applies these before its environment and command line, so a preset line would
// override a load mode set there (llama.cpp common_params_apply_system_config). It opens a
// relative path from its working directory.
export function nativeLlamaConfigPaths(env: NodeJS.ProcessEnv, cwd = "") {
  const roots =
    process.platform === "win32"
      ? [env.PROGRAMDATA, env.APPDATA]
      : ["/etc", env.XDG_CONFIG_HOME || path.join(env.HOME || os.userInfo().homedir, ".config")];
  return roots.flatMap((root) =>
    root ? [path.resolve(cwd, root, "llama.cpp", "config.ini")] : [],
  );
}

async function hasNativeChoice(env: NodeJS.ProcessEnv, cwd = ""): Promise<boolean> {
  for (const file of nativeLlamaConfigPaths(env, cwd)) {
    try {
      if (hasNativeLoadModeChoice(await fs.readFile(file, "utf8"))) {
        return true;
      }
    } catch (error) {
      if (asOptionalRecord(error)?.code !== "ENOENT") {
        throw error;
      }
    }
  }
  return false;
}

// true: write `load-mode = dio`; false: keep llama.cpp's default; undefined: not known yet.
// Only filesystem checks are awaited, never the child processes.
export async function lookupDirectIoDefault(params: {
  command: string;
  asset?: LlamaServerAsset;
  localService?: ModelProviderConfig["localService"];
}): Promise<boolean | undefined> {
  const { command } = params;
  const { cwd, env: serviceEnv } = params.localService ?? {};
  // Managed builds, CPU or CUDA, keep llama.cpp's default: it was measured only on operators'
  // own CUDA builds. The service launcher rejects a relative command.
  if (
    process.platform !== "linux" ||
    (params.asset ?? findManagedLlamaServerAsset(command)) ||
    !path.isAbsolute(command)
  ) {
    return false;
  }
  try {
    const stat = await fs.stat(command);
    const env = { ...process.env, ...serviceEnv };
    if (!stat.isFile() || (await hasNativeChoice(env, cwd))) {
      return false;
    }
    // A downgraded build must not inherit a yes: its router would reject the key at startup.
    const key = JSON.stringify([command, stat.mtimeMs, stat.size, cwd, serviceEnv]);
    const known = probes.get(key);
    const signal = owner;
    if (known || !signal || signal.aborted) {
      return known?.answer;
    }
    const probe: { answer?: boolean } = {};
    probes.set(key, probe);
    const launch = { cwd, env, killSignal: "SIGKILL" as const };
    const run = (flag: string) =>
      runServerCommand(command, [flag], signal, undefined, undefined, launch);
    void (async () => {
      const devices = await run("--list-devices");
      probe.answer =
        CUDA_DEVICE_PATTERN.test(devices) && LOAD_MODE_OPTION_PATTERN.test(await run("--help"));
    })().catch(() => probes.delete(key)); // The next lookup starts over.
    return undefined;
  } catch {
    // Missing binary during replacement or unreadable config.ini.
    return undefined;
  }
}
