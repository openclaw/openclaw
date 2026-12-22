import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { sleepWithAbort } from "@openclaw/retry";
import { createConfigIO } from "../config/io.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { ignoreMissingPath } from "../infra/errno.js";
import {
  compareOpenClawReleaseVersions,
  compareSemverStrings,
} from "../infra/npm-registry-spec.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { resolveEffectiveUpdateChannel, type UpdateChannel } from "../infra/update-channels.js";
import {
  resolveNpmChannelTag,
  resolveUpdateInstallKind,
  resolveUpdateRegistryTarget,
} from "../infra/update-check.js";
import { redactSensitiveText } from "../logging/redact.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { VERSION } from "../version.js";
import type { PreparedNodeRuntimeUpdate } from "./auto-update-install.js";
import { isNodeHostLauncherChild, requestNodeHostLauncherRestart } from "./launcher-client.js";

const CHECK_INTERVAL_MS = 60 * 60_000;
const IDLE_CHECK_INTERVAL_MS = 30_000;
const MIN_ACTIVATION_INTERVAL_MS = 12 * CHECK_INTERVAL_MS;
const RELEASE_NAME = /^(.+)-[0-9a-f]{64}(?:-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/u;

export async function pruneNodeRuntimeReleases(
  stateDir: string,
  packageRoot: string,
): Promise<string[]> {
  const runtimeDirectory = path.join(stateDir, "node-runtime");
  let releases: string;
  try {
    releases = await fs.realpath(path.join(runtimeDirectory, "releases"));
  } catch (error) {
    return ignoreMissingPath(error) ?? [];
  }
  const releaseOf = async (target: string) => {
    try {
      const relative = path.relative(releases, await fs.realpath(target));
      return relative.startsWith("..") || path.isAbsolute(relative)
        ? undefined
        : relative.split(path.sep)[0];
    } catch (error) {
      return ignoreMissingPath(error);
    }
  };
  const inUse = new Set(
    await Promise.all(
      [packageRoot, "current", "current.previous"].map((target) =>
        releaseOf(path.resolve(runtimeDirectory, target)),
      ),
    ),
  );
  const names = await fs.readdir(releases);
  const versions = new Map(
    names.flatMap((name) => {
      const version = RELEASE_NAME.exec(name)?.[1];
      return version && compareOpenClawReleaseVersions(version, VERSION) !== null
        ? [[name, version] as const]
        : [];
    }),
  );
  const newer = (left: string, right: string) =>
    (compareOpenClawReleaseVersions(left, right) ?? 0) > 0;
  const selected = [...inUse].flatMap((name) => versions.get(name ?? "") ?? []);
  const baseline = selected.reduce(
    (max, version) => (newer(version, max) ? version : max),
    VERSION,
  );
  const retained = new Set(
    [...new Set(versions.values())]
      .filter((version) => !newer(version, baseline))
      .toSorted((left, right) => compareOpenClawReleaseVersions(right, left) ?? 0)
      .slice(0, 2),
  );
  const removed: string[] = [];
  for (const name of names) {
    const version = versions.get(name);
    if (name.startsWith(".collecting-")) {
      await fs.rm(path.join(releases, name), { recursive: true, force: true });
    }
    if (!version || inUse.has(name) || retained.has(version) || newer(version, baseline)) {
      continue;
    }
    const doomed = path.join(releases, `.collecting-${name}-${randomBytes(4).toString("hex")}`);
    try {
      await fs.rename(path.join(releases, name), doomed);
    } catch {
      continue;
    }
    await fs.rm(doomed, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

type NodeUpdateRuntime = {
  tryPauseForUpdate(): Promise<boolean>;
  /** Set while an advertised command reads this machine's agent databases. */
  localAgentSessionConfig(): OpenClawConfig | undefined;
  resumeAfterUpdate(): void;
};

export function startNodeHostAutoUpdate(params: {
  runtime: NodeUpdateRuntime;
  onRestartAccepted: () => void;
  log: (message: string) => void;
  signal: AbortSignal;
}): { stop: () => Promise<void>; wake: () => void } {
  const controller = new AbortController();
  const signal = AbortSignal.any([params.signal, controller.signal]);
  const env = process.env;
  const stateDir = resolveStateDir(env);
  const configIO = createConfigIO({ env, observe: false, pluginValidation: "skip" });
  let pending: (PreparedNodeRuntimeUpdate & { channel: UpdateChannel }) | undefined;
  let handedOff = false;
  let waitingLogged = false;
  let sleeping: AbortController | undefined;

  const readPolicy = async () => {
    const snapshot = await configIO.readConfigFileSnapshot();
    signal.throwIfAborted();
    if (!snapshot.valid) {
      throw new Error("Node auto-update deferred: fix the invalid OpenClaw configuration first.");
    }
    const channel = resolveEffectiveUpdateChannel({
      configChannel: snapshot.config.update?.channel,
      currentVersion: VERSION,
      installKind: "package",
    }).channel;
    return {
      enabled:
        snapshot.config.nodeHost?.autoUpdate?.enabled !== false &&
        snapshot.config.update?.checkOnStart !== false &&
        !isTruthyEnvValue(env.OPENCLAW_NO_AUTO_UPDATE) &&
        !isTruthyEnvValue(env.OPENCLAW_NO_RESPAWN) &&
        (channel === "stable" || channel === "beta"),
      channel,
    };
  };

  const activationAllowed = async () => {
    try {
      const current = await fs.lstat(path.join(stateDir, "node-runtime", "current"));
      signal.throwIfAborted();
      return Date.now() - current.mtimeMs >= MIN_ACTIVATION_INTERVAL_MS;
    } catch (error) {
      ignoreMissingPath(error);
      return true;
    }
  };

  const tryActivate = async () => {
    const candidate = pending;
    if (!candidate) {
      return CHECK_INTERVAL_MS;
    }
    signal.throwIfAborted();
    if (!(await params.runtime.tryPauseForUpdate())) {
      if (!waitingLogged) {
        params.log(
          `node auto-update ${candidate.version} is ready; waiting for active work to finish`,
        );
        waitingLogged = true;
      }
      return IDLE_CHECK_INTERVAL_MS;
    }
    try {
      const { assertNodeRuntimeUpdateCompatible } = await import("./auto-update-compatibility.js");
      signal.throwIfAborted();
      await assertNodeRuntimeUpdateCompatible({
        packageRoot: candidate.packageRoot,
        stateDir,
        signal,
        agentSessionConfig: params.runtime.localAgentSessionConfig(),
      });
      const intervalAllowed = await activationAllowed();
      const policy = await readPolicy();
      signal.throwIfAborted();
      if (!policy.enabled || policy.channel !== candidate.channel || !intervalAllowed) {
        pending = undefined;
        return CHECK_INTERVAL_MS;
      }
      await requestNodeHostLauncherRestart({
        runtimeRoot: candidate.runtimeRoot,
        version: candidate.version,
      });
      handedOff = true;
      params.log(`node auto-update restarting into ${candidate.version}`);
      params.onRestartAccepted();
      return CHECK_INTERVAL_MS;
    } finally {
      if (!handedOff) {
        params.runtime.resumeAfterUpdate();
      }
    }
  };

  const check = async () => {
    const policy = await readPolicy();
    if (!policy.enabled) {
      pending = undefined;
      return CHECK_INTERVAL_MS;
    }
    if (pending) {
      if (pending.channel !== policy.channel) {
        pending = undefined;
        return CHECK_INTERVAL_MS;
      }
      return await tryActivate();
    }
    const available = await resolveNpmChannelTag({
      channel: policy.channel,
      env,
      signal,
      ...(process.versions.bun ? resolveUpdateRegistryTarget({ env }) : {}),
      runCommand: process.versions.bun
        ? undefined
        : (argv, options) => runCommandWithTimeout(argv, { ...options, signal }),
    });
    signal.throwIfAborted();
    if (available.error) {
      throw new Error(`Node auto-update discovery failed: ${available.error}`);
    }
    if (!available.version || (compareSemverStrings(available.version, VERSION) ?? 0) <= 0) {
      return CHECK_INTERVAL_MS;
    }
    if (!(await activationAllowed())) {
      return CHECK_INTERVAL_MS;
    }
    params.log(`node auto-update preparing ${available.version}`);
    const { prepareNodeRuntimeUpdate } = await import("./auto-update-install.js");
    signal.throwIfAborted();
    const candidate = await prepareNodeRuntimeUpdate({
      targetVersion: available.version,
      stateDir,
      signal,
    });
    signal.throwIfAborted();
    for (const warning of candidate.warnings ?? []) {
      params.log(redactSensitiveText(warning));
    }
    pending = { ...candidate, channel: policy.channel };
    waitingLogged = false;
    return await tryActivate();
  };

  const task = (async () => {
    if (!isNodeHostLauncherChild()) {
      return;
    }
    const root = await resolveOpenClawPackageRoot({
      moduleUrl: import.meta.url,
      argv1: process.argv[1],
    });
    if (!root || (await resolveUpdateInstallKind(root, { signal })) !== "package") {
      return;
    }
    void pruneNodeRuntimeReleases(stateDir, root).then(
      (removed) => {
        if (removed.length) {
          params.log(`node auto-update removed old runtime releases: ${removed.join(", ")}`);
        }
      },
      (error: unknown) =>
        params.log(
          `node auto-update kept old runtime releases: ${redactSensitiveText(String(error))}`,
        ),
    );
    while (!signal.aborted) {
      let delay = CHECK_INTERVAL_MS;
      try {
        delay = await check();
      } catch (error) {
        if (signal.aborted) {
          break;
        }
        pending = undefined;
        params.log(redactSensitiveText(String(error)));
      }
      if (handedOff) {
        break;
      }
      sleeping = new AbortController();
      try {
        await sleepWithAbort(delay, AbortSignal.any([signal, sleeping.signal]), { ref: false });
      } catch (error) {
        if (!sleeping.signal.aborted || signal.aborted) {
          throw error;
        }
      } finally {
        sleeping = undefined;
      }
    }
  })().catch((error: unknown) => {
    if (!signal.aborted) {
      params.log(`node auto-update stopped: ${redactSensitiveText(String(error))}`);
    }
  });

  return {
    stop: async () => {
      controller.abort();
      await task;
    },
    wake: () => sleeping?.abort(),
  };
}
