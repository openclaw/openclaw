import fs from "node:fs/promises";
import path from "node:path";
import {
  parseNodeHostInvocation,
  resolveNodeHostRuntimeSelection,
} from "../../node-host-launcher.mjs";
import { resolveNodeService } from "../daemon/node-service.js";
import { resolveRuntimeScriptPosition } from "../daemon/runtime-binary.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import { resolveServiceManagerEnv } from "../daemon/service-process-env.js";
import { hasGatewayServiceLauncherOverride } from "../daemon/service-types.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import {
  compareOpenClawReleaseVersions,
  isExactRegistryVersion,
} from "../infra/npm-registry-spec.js";
import { resolveNodeHostLauncherStateDir } from "../node-host/launcher-bootstrap.js";
import { isNodeOnlyUpdateInstallation, readNodeOnlyPendingTrial } from "./installation-identity.js";
import { hasReleaseUpdateOwner } from "./store.js";

type NodeRuntimeForecast = {
  version: string | null;
  source: "package" | "managed" | "unknown";
  reason: string;
};

export async function forecastNodeRuntime(params: {
  root: string;
  targetVersion: string | null;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<NodeRuntimeForecast | undefined> {
  const unknown = (reason: string): NodeRuntimeForecast => ({
    version: null,
    source: "unknown",
    reason,
  });
  try {
    const command = await resolveNodeService().readCommand(params.env, {
      requireEffective: true,
      inspectStateIdentity: true,
      timeoutMs: params.timeoutMs,
    });
    if (!command) {
      return undefined;
    }
    if (
      command.stateIdentityUnverified ||
      command.foreignServiceAccount !== undefined ||
      command.reloadPending ||
      hasGatewayServiceLauncherOverride(command) ||
      (command.workingDirectory !== undefined && !path.isAbsolute(command.workingDirectory))
    ) {
      return unknown("The node service's effective launch context could not be verified.");
    }
    const { position } = resolveRuntimeScriptPosition(command.programArguments);
    const executable = command.programArguments[0];
    const entry = command.programArguments[1];
    if (
      position !== 1 ||
      !executable ||
      !path.isAbsolute(executable) ||
      !entry ||
      !path.isAbsolute(entry)
    ) {
      return unknown("The node service does not use a verified direct package launcher.");
    }
    const root = await fs.realpath(params.root);
    if ((await fs.realpath(entry)) !== (await fs.realpath(path.join(root, "openclaw.mjs")))) {
      return unknown("The node service uses a different package or entrypoint.");
    }
    for (const source of [".git", "src/entry.ts"]) {
      if (await fs.lstat(path.join(root, source)).catch(ignoreMissingPath)) {
        return unknown("Source checkouts do not use packaged node runtime selection.");
      }
    }
    const cwd = command.workingDirectory ? await fs.realpath(command.workingDirectory) : undefined;
    const env = withUserPathBaseDirectory(cwd, () =>
      mergeGatewayServiceEnv(resolveServiceManagerEnv(params.env), command),
    );
    if (env.OPENCLAW_WRAPPER?.trim() || env.NODE_OPTIONS?.trim()) {
      return unknown("The node service has custom runtime options or a wrapper.");
    }
    if (!parseNodeHostInvocation(command.programArguments.slice(2), env)) {
      return unknown("The service command does not enter the packaged node launcher.");
    }
    if (!cwd && !path.isAbsolute(env.OPENCLAW_STATE_DIR?.trim() ?? "")) {
      return unknown(
        "The node service's working directory is unavailable for state-path resolution.",
      );
    }
    const stateDir = withUserPathBaseDirectory(cwd, () =>
      resolveNodeHostLauncherStateDir(command.programArguments, env),
    );
    if (!stateDir) {
      return unknown("The node service's profile could not be resolved.");
    }
    if (!params.targetVersion || !isExactRegistryVersion(params.targetVersion)) {
      return unknown("The requested package version is unresolved.");
    }
    const nodeOnlyPackage = (await hasReleaseUpdateOwner(params.env))
      ? await readNodeOnlyPendingTrial(root, params.env)
      : await isNodeOnlyUpdateInstallation(params.env);
    if (!nodeOnlyPackage) {
      return unknown(
        "A node-only package replacement could not be verified; preparing a Gateway release does not replace the node's package.",
      );
    }
    const selection = resolveNodeHostRuntimeSelection(
      {
        entryPath: entry,
        packageRoot: root,
        manifest: { name: "openclaw", version: params.targetVersion },
      },
      path.join(stateDir, "node-runtime"),
      compareOpenClawReleaseVersions,
    );
    const managed = Boolean(selection.runtime.runtimeRoot);
    const reason = managed
      ? "The selected managed release takes precedence over the package; package replacement alone does not change that selection."
      : selection.error
        ? "The current launcher ignores the invalid managed selection and uses the package."
        : "The current launcher selects the requested package.";
    return {
      version: selection.runtime.manifest.version,
      source: managed ? "managed" : "package",
      reason:
        reason +
        " Assumes package replacement succeeds and the target retains the current launcher rules. Selection may change before restart.",
    };
  } catch {
    return unknown("The node service, profile or managed runtime could not be inspected.");
  }
}
