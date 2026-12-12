import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CUDA_DEVICE_PATTERN, runServerCommand } from "./llama-server-install.js";
import { hasNativeLoadModeChoice } from "./llama-server-preset.js";

const LOAD_MODE_OPTION_PATTERN = /^[ \t]*(?:-[\w-]+,[ \t]*)*--load-mode[ \t]/mu;
const CUDA_PROBE_RETRY_MS = 60_000;
type CudaProbe = {
  answer?: boolean;
  retryAt?: number;
  // Present while the commands run.
  bind?: (service: AbortSignal | undefined) => void;
};
const cudaProbes = new Map<string, { version: string; contexts: Map<string, CudaProbe> }>();
type LaunchContext = { cwd?: string; env?: NodeJS.ProcessEnv };
const liveServices = new Map<AbortSignal, { command: string; context: LaunchContext }>();

// The files llama-server applies before its environment and command line, so a preset line
// would override a load mode set there (llama.cpp common_params_apply_system_config).
function nativeConfigFiles(env: NodeJS.ProcessEnv): string[] {
  const config = env.XDG_CONFIG_HOME || path.join(env.HOME || os.userInfo().homedir, ".config");
  return ["/etc/llama.cpp/config.ini", path.join(config, "llama.cpp", "config.ini")];
}

// A missing file is no choice. One that cannot be read fails the probe: no answer.
async function readsNativeLoadMode(env: NodeJS.ProcessEnv): Promise<boolean> {
  for (const file of nativeConfigFiles(env)) {
    if (fs.existsSync(file) && hasNativeLoadModeChoice(await fs.promises.readFile(file, "utf8"))) {
      return true;
    }
  }
  return false;
}

function contextKey(cwd: string, env: NodeJS.ProcessEnv): string {
  const environment = createHash("sha256")
    .update(
      JSON.stringify(
        Object.entries(env)
          .filter(([, value]) => value !== undefined)
          .toSorted(([left], [right]) => Number(left > right) - Number(left < right)),
      ),
    )
    .digest("hex");
  // An added, edited or removed config.ini is read by a new probe.
  const config = nativeConfigFiles(env).map((file) => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat && [stat.mtimeMs, stat.size];
  });
  return JSON.stringify([cwd, environment, config]);
}

export function lookupLlamaServerCuda(
  command: string,
  service?: LaunchContext & { signal?: AbortSignal; registerOnly?: boolean },
): boolean | undefined {
  if (!path.isAbsolute(command)) {
    return false;
  }
  // A live Gateway service owns every probe of its launch context, also one that a request
  // starts later: after a cooldown, for a replaced binary, or once its working directory
  // exists or resolves elsewhere. So it registers before anything here can fail.
  const asking = service?.signal;
  if (asking && !asking.aborted && !liveServices.has(asking)) {
    liveServices.set(asking, { command, context: { cwd: service?.cwd, env: service?.env } });
    asking.addEventListener("abort", () => liveServices.delete(asking), { once: true });
  }
  try {
    const stat = fs.statSync(command, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) {
      return false;
    }
    const launch = {
      killSignal: "SIGKILL" as const,
      cwd: fs.realpathSync.native(service?.cwd ?? process.cwd()),
      env: { ...process.env, ...service?.env },
    };
    const key = contextKey(launch.cwd, launch.env);
    if (!stat) {
      return undefined;
    }
    const version = JSON.stringify([stat.mtimeMs, stat.size]);
    let binary = cudaProbes.get(command);
    if (binary?.version !== version) {
      binary = { version, contexts: new Map() };
      cudaProbes.set(command, binary);
    }
    const known = binary.contexts.get(key);
    if (known && (known.retryAt === undefined || performance.now() < known.retryAt)) {
      known.bind?.(service?.signal);
      return known.answer;
    }
    if (service?.signal?.aborted || service?.registerOnly) {
      return undefined;
    }
    // A retired Gateway service ends the probe it began or joined: its command, working
    // directory and environment may be stale. The next lookup starts over.
    const retired = new AbortController();
    const retire = () => retired.abort();
    const services = new Set<AbortSignal>();
    const probe: CudaProbe = {
      bind: (signal) => {
        if (signal && !services.has(signal)) {
          services.add(signal);
          signal.addEventListener("abort", retire, { once: true });
        }
      },
    };
    const contexts = binary.contexts;
    contexts.set(key, probe);
    retired.signal.addEventListener("abort", () => {
      if (contexts.get(key) === probe) {
        contexts.delete(key);
      }
    });
    for (const [owner, registered] of liveServices) {
      if (registered.command !== command) {
        continue;
      }
      try {
        // Where the service's working directory leads now, not where it led at registration.
        const cwd = fs.realpathSync.native(registered.context.cwd ?? process.cwd());
        if (contextKey(cwd, { ...process.env, ...registered.context.env }) === key) {
          probe.bind?.(owner);
        }
      } catch {
        // An unavailable working directory cannot own this launch.
      }
    }
    const settle = () => {
      probe.bind = undefined;
      for (const signal of services) {
        signal.removeEventListener("abort", retire);
      }
    };
    const run = async (flag: string) => {
      retired.signal.throwIfAborted();
      if (flag === "--help") {
        const current = fs.statSync(command, { throwIfNoEntry: false });
        if (!current || current.mtimeMs !== stat.mtimeMs || current.size !== stat.size) {
          throw new Error("llama-server changed during the capability probe");
        }
      }
      return await runServerCommand(command, [flag], retired.signal, undefined, undefined, launch);
    };
    void run("--list-devices")
      .then(
        async (devices) =>
          CUDA_DEVICE_PATTERN.test(devices) &&
          LOAD_MODE_OPTION_PATTERN.test(await run("--help")) &&
          !(await readsNativeLoadMode(launch.env)),
      )
      .then(
        (answer) => {
          settle();
          probe.answer = answer;
        },
        () => {
          settle();
          probe.retryAt = performance.now() + CUDA_PROBE_RETRY_MS;
        },
      );
    return undefined;
  } catch {
    return undefined;
  }
}
