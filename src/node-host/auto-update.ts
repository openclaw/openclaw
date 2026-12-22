import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { sleepWithAbort } from "@openclaw/retry";
import type { NodeUpdateStatus } from "../../packages/gateway-protocol/src/schema/nodes.js";
import { createConfigIO } from "../config/io.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  compareOpenClawReleaseVersions,
  compareSemverStrings,
} from "../infra/npm-registry-spec.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import {
  isBetaTag,
  isStableTag,
  resolveEffectiveUpdateChannel,
  type UpdateChannel,
} from "../infra/update-channels.js";
import {
  fetchNpmTagVersion,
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

type NodeUpdateRequest = { requestId: string; targetVersion?: string };

export type NodeHostAutoUpdater = {
  stop: () => Promise<void>;
  /** Call after each Gateway connection: checks now and repeats an unconfirmed status. */
  wake: () => void;
  /** Update as soon as the node is idle. Returns false once a restart is under way. */
  request: (request: NodeUpdateRequest) => boolean;
  /**
   * Report how a requested restart ended. A reason on a done update means it was not saved for the
   * next start; every later result repeats it, because only another version can clear it.
   */
  reportOutcome: (status: NodeUpdateStatus) => void;
};

export function startNodeHostAutoUpdate(params: {
  runtime: NodeUpdateRuntime;
  onRestartAccepted: () => void;
  log: (message: string) => void;
  signal: AbortSignal;
  sendStatus: (status: NodeUpdateStatus) => Promise<unknown>;
}): NodeHostAutoUpdater {
  const controller = new AbortController();
  const signal = AbortSignal.any([params.signal, controller.signal]);
  const env = process.env;
  const stateDir = resolveStateDir(env);
  const configIO = createConfigIO({ env, observe: false, pluginValidation: "skip" });
  let pending:
    | (PreparedNodeRuntimeUpdate & { channel: UpdateChannel; request?: NodeUpdateRequest })
    | undefined;
  let requested: NodeUpdateRequest | undefined;
  let recheck = false;
  let unavailable: string | undefined;
  let unconfirmed: NodeUpdateStatus | undefined;
  let unsavedWarning: string | undefined;
  let handedOff = false;
  let waitingLogged = false;
  let sleeping: AbortController | undefined;

  const sendUnconfirmed = () => {
    const status = unconfirmed;
    if (!status) {
      return;
    }
    params.sendStatus(status).then(
      () => {
        if (
          !unsavedWarning &&
          unconfirmed === status &&
          (status.phase === "done" || status.phase === "failed")
        ) {
          unconfirmed = undefined;
        }
      },
      () => {},
    );
  };
  const report = (status: NodeUpdateStatus) => {
    unconfirmed = status.reason
      ? { ...status, reason: truncateUtf16Safe(redactSensitiveText(status.reason), 2_000) }
      : status;
    sendUnconfirmed();
  };
  /** Reports nothing for an automatic check or a request that a newer one replaced. */
  const reportRequest = (
    request: NodeUpdateRequest | undefined,
    phase: NodeUpdateStatus["phase"],
    details: Pick<NodeUpdateStatus, "targetVersion" | "reason"> = {},
  ) => {
    if (!request || request !== requested) {
      return;
    }
    if (phase === "done" || phase === "failed") {
      requested = undefined;
    }
    report({
      requestId: request.requestId,
      phase,
      targetVersion: request.targetVersion,
      ...details,
      ...(unsavedWarning && (phase === "done" || phase === "failed")
        ? { reason: [details.reason, unsavedWarning].filter(Boolean).join(" ") }
        : {}),
    });
  };
  const disable = (reason: string) => {
    unavailable = reason;
    reportRequest(requested, "failed", { reason });
  };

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
    const disabledBy =
      snapshot.config.nodeHost?.autoUpdate?.enabled === false
        ? "nodeHost.autoUpdate.enabled is false"
        : snapshot.config.update?.checkOnStart === false
          ? "update.checkOnStart is false"
          : [env.OPENCLAW_NO_AUTO_UPDATE, env.OPENCLAW_NO_RESPAWN].some(isTruthyEnvValue)
            ? "OPENCLAW_NO_AUTO_UPDATE or OPENCLAW_NO_RESPAWN is set"
            : channel !== "stable" && channel !== "beta"
              ? `the ${channel} update channel is not supported`
              : undefined;
    return { disabledBy, channel };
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

  const lookup: Omit<Parameters<typeof resolveNpmChannelTag>[0], "channel"> = {
    env,
    signal,
    ...(process.versions.bun ? resolveUpdateRegistryTarget({ env }) : {}),
    runCommand: process.versions.bun
      ? undefined
      : (argv, options) => runCommandWithTimeout(argv, { ...options, signal }),
  };
  const isNewer = (version: string) => (compareSemverStrings(version, VERSION) ?? 0) > 0;
  const resolveTargetVersion = async (channel: UpdateChannel, preferred: string | undefined) => {
    if (
      preferred &&
      isNewer(preferred) &&
      (isStableTag(preferred) || (channel === "beta" && isBetaTag(preferred))) &&
      (await fetchNpmTagVersion({ ...lookup, tag: preferred })).version === preferred
    ) {
      return preferred;
    }
    signal.throwIfAborted();
    const available = await resolveNpmChannelTag({ ...lookup, channel });
    if (available.error) {
      throw new Error(`Node auto-update discovery failed: ${available.error}`);
    }
    return available.version && isNewer(available.version) ? available.version : undefined;
  };

  const tryActivate = async () => {
    const candidate = pending;
    if (!candidate) {
      return CHECK_INTERVAL_MS;
    }
    const { request } = candidate;
    signal.throwIfAborted();
    if (!(await params.runtime.tryPauseForUpdate())) {
      if (!waitingLogged) {
        params.log(
          `node auto-update ${candidate.version} is ready; waiting for active work to finish`,
        );
        waitingLogged = true;
        reportRequest(request, "waiting", {
          targetVersion: candidate.version,
          reason: "Waiting for active work on this device to finish.",
        });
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
      const intervalAllowed = request !== undefined || (await activationAllowed());
      const policy = await readPolicy();
      signal.throwIfAborted();
      const superseded = request !== requested;
      if (
        superseded ||
        policy.disabledBy ||
        policy.channel !== candidate.channel ||
        !intervalAllowed
      ) {
        pending = undefined;
        return request ? 0 : CHECK_INTERVAL_MS;
      }
      reportRequest(request, "restarting", { targetVersion: candidate.version });
      await requestNodeHostLauncherRestart({
        runtimeRoot: candidate.runtimeRoot,
        version: candidate.version,
        ...(request ? { requestId: request.requestId } : {}),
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

  const check = async (request: NodeUpdateRequest | undefined) => {
    const policy = await readPolicy();
    if (policy.disabledBy) {
      pending = undefined;
      reportRequest(request, "failed", {
        reason: `Updates are turned off on this device: ${policy.disabledBy}.`,
      });
      return CHECK_INTERVAL_MS;
    }
    if (pending && pending.channel !== policy.channel) {
      pending = undefined;
      if (!request) {
        return CHECK_INTERVAL_MS;
      }
    }
    if (pending && pending.request === request) {
      return await tryActivate();
    }
    reportRequest(request, "preparing", { targetVersion: request?.targetVersion });
    const targetVersion = await resolveTargetVersion(policy.channel, request?.targetVersion);
    signal.throwIfAborted();
    if (!targetVersion) {
      reportRequest(request, "done", {
        targetVersion: VERSION,
        reason: `Already on the newest usable version (${VERSION}).`,
      });
      return CHECK_INTERVAL_MS;
    }
    if (!request && !(await activationAllowed())) {
      return CHECK_INTERVAL_MS;
    }
    if (request) {
      request.targetVersion = targetVersion;
    }
    params.log(`node auto-update preparing ${targetVersion}`);
    reportRequest(request, "preparing", { targetVersion });
    const { prepareNodeRuntimeUpdate } = await import("./auto-update-install.js");
    signal.throwIfAborted();
    const candidate = await prepareNodeRuntimeUpdate({
      targetVersion,
      stateDir,
      signal,
    });
    signal.throwIfAborted();
    for (const warning of candidate.warnings ?? []) {
      params.log(redactSensitiveText(warning));
    }
    pending = { ...candidate, channel: policy.channel, request };
    waitingLogged = false;
    return await tryActivate();
  };

  const task = (async () => {
    if (!isNodeHostLauncherChild()) {
      disable("This device's node process has no update supervisor.");
      return;
    }
    const root = await resolveOpenClawPackageRoot({
      moduleUrl: import.meta.url,
      argv1: process.argv[1],
    });
    if (!root || (await resolveUpdateInstallKind(root, { signal })) !== "package") {
      disable("OpenClaw on this device is not a package install, so it cannot update itself.");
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
      recheck = false;
      const request = requested;
      try {
        delay = await check(request);
      } catch (error) {
        if (signal.aborted) {
          break;
        }
        pending = undefined;
        params.log(redactSensitiveText(String(error)));
        reportRequest(request, "failed", { reason: formatErrorMessage(error) });
      }
      if (handedOff) {
        break;
      }
      if (recheck) {
        continue;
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
      disable(formatErrorMessage(error));
    }
  });

  return {
    stop: async () => {
      controller.abort();
      await task;
    },
    wake: () => {
      sendUnconfirmed();
      sleeping?.abort();
    },
    request: (request) => {
      if (handedOff || signal.aborted) {
        return false;
      }
      requested = request;
      if (unavailable) {
        disable(unavailable);
      } else {
        recheck = true;
        sleeping?.abort();
      }
      return true;
    },
    reportOutcome: (status) => {
      unsavedWarning = status.phase === "done" ? status.reason : undefined;
      report(status);
    },
  };
}
