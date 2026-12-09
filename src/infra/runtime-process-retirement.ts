import fs from "node:fs";
import path from "node:path";
import { resolveRuntimeScriptPosition } from "../daemon/runtime-binary.js";
import { signalProcessTree } from "../process/kill-tree.js";
import { readProcessGroupMembers } from "../process/supervisor/service-child-group-ownership.js";
import {
  readGatewayLockProcessCmdline,
  readGatewayLockProcessStartTime,
} from "./gateway-lock-process.js";
import {
  classifyOpenClawEntrypointPath,
  readProcessPackageIdentity,
} from "./gateway-process-argv.js";
import { inspectPortUsage } from "./ports-inspect.js";
import { pluginRuntimeProcessManifest } from "./runtime-process-manifest.js";

export async function retirePluginRuntimeListenerV1(params: {
  runtime: keyof typeof pluginRuntimeProcessManifest;
  port: number;
  verifyOwner: () => Promise<boolean>;
  signal: AbortSignal;
}): Promise<boolean> {
  params.signal.throwIfAborted();
  if (!["linux", "darwin", "win32"].includes(process.platform)) {
    return false;
  }
  const spec = pluginRuntimeProcessManifest[params.runtime];
  const usage = await inspectPortUsage(params.port, {
    probeHosts: ["127.0.0.1"],
    signal: params.signal,
  });
  const pids = [
    ...new Set(
      usage.listeners
        .map((listener) => listener.pid)
        .filter((pid): pid is number => pid !== undefined),
    ),
  ];
  if (usage.status !== "busy" || pids.length !== 1 || pids[0] === process.pid) {
    return false;
  }
  const pid = pids[0]!;
  const linux = process.platform === "linux";
  const readBirth = linux
    ? () => readGatewayLockProcessStartTime(pid, process.platform, 2_000)
    : await import("@openclaw/proc-safe/identity").then(({ readProcessIdentity }) => () => {
        const identity = readProcessIdentity(pid);
        return identity && !identity.exited ? identity.startTimeMicros : null;
      });
  const birth = readBirth();
  const sameUser = linux
    ? (() => {
        const uid = process.getuid?.();
        if (uid === undefined) {
          return false;
        }
        for (const row of readProcessGroupMembers(2_000, { readDarwinCommand: () => undefined })) {
          if (row.pid === pid) {
            return row.command?.uid === uid;
          }
        }
        return false;
      })()
    : (await import("@openclaw/proc-safe/inspect"))
        .listProcesses({ timeoutMs: 2_000 })
        .some((row) => row.pid === pid && row.owner === "same");
  if (!sameUser || birth === null) {
    return false;
  }
  const commandMatches = () => {
    const argv = readGatewayLockProcessCmdline(pid, process.platform, 2_000);
    if (!argv) {
      return false;
    }
    const { position } = resolveRuntimeScriptPosition(argv);
    if (typeof position !== "number") {
      return false;
    }
    const args = argv.slice(position + 1);
    if (args.length !== 2 || args[0] !== "--port" || args[1] !== String(params.port)) {
      return false;
    }
    const script = argv[position]!;
    const source = `${path.posix.dirname(spec.ownerSource)}/${spec.sourceWorkerName}.ts`;
    const classified = classifyOpenClawEntrypointPath(script, {
      pid,
      additionalEntrypoints: [source, `dist/${spec.distWorkerPath}`],
      requirePackageIdentity: true,
    });
    if (classified.kind === "openclaw" && classified.packageIdentity) {
      const relative = path
        .relative(classified.packageIdentity.root, classified.packageIdentity.entrypoint)
        .split(path.sep)
        .join("/");
      return relative === source || relative === `dist/${spec.distWorkerPath}`;
    }
    if (!spec.package || !path.isAbsolute(script)) {
      return false;
    }
    let resolved: string;
    try {
      resolved = fs.realpathSync(script);
    } catch {
      return false;
    }
    const suffix = `/${spec.package.distWorkerPath}`;
    if (!resolved.split(path.sep).join("/").endsWith(suffix)) {
      return false;
    }
    const root = resolved.slice(0, -suffix.length);
    const identity = readProcessPackageIdentity(root);
    return identity.kind === "package" && identity.name === spec.package.name;
  };
  if (!commandMatches() || !(await params.verifyOwner())) {
    return false;
  }
  const currentUsage = await inspectPortUsage(params.port, {
    probeHosts: ["127.0.0.1"],
    signal: params.signal,
  });
  params.signal.throwIfAborted();
  if (
    currentUsage.status !== "busy" ||
    !currentUsage.listeners.length ||
    currentUsage.listeners.some((listener) => listener.pid !== pid) ||
    readBirth() !== birth ||
    !commandMatches()
  ) {
    return false;
  }
  await new Promise<void>((resolve) => {
    signalProcessTree(pid, "SIGTERM", { detached: false, onComplete: resolve });
  });
  return true;
}
