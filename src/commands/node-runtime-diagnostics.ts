import { nodeRuntimeFailure } from "../../node-sqlite.mjs";
import {
  formatNodeSecurityWarning,
  formatUnsupportedNodeVersionMessage,
  SUPPORTED_NODE_VERSIONS,
} from "../../node-version.mjs";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { isDefaultInstallIdentity } from "../config/paths.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { isNodeRuntime } from "../daemon/runtime-binary.js";
import { resolveNodeRuntimeInfo } from "../daemon/runtime-paths.js";
import { summarizeGatewayServiceLayout } from "../daemon/service-layout.js";
import { resolveGatewayService } from "../daemon/service.js";
import type { HealthFinding } from "../flows/health-checks.js";
import { formatInstallOwnerMessage, readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { detectRuntime } from "../infra/runtime-guard.js";

const CHECK_ID = "core/doctor/node-runtime";

export async function collectNodeRuntimeFindings(
  env: NodeJS.ProcessEnv = process.env,
): Promise<HealthFinding[]> {
  const findings: HealthFinding[] = [];
  const cliRuntime = await detectRuntime();
  if (cliRuntime.kind === "node" && cliRuntime.sqliteProbe) {
    const failure = nodeRuntimeFailure(cliRuntime.version, cliRuntime.sqliteProbe);
    const securityWarning = failure ? null : formatNodeSecurityWarning(cliRuntime.version);
    if (failure || securityWarning) {
      const installOwner = await readInstallOwner(
        await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url, argv1: process.argv[1] }),
      );
      findings.push({
        checkId: CHECK_ID,
        severity: failure ? "error" : "warning",
        source: "cli",
        message: failure ?? `SECURITY WARNING: ${securityWarning}`,
        requirement: failure ? SUPPORTED_NODE_VERSIONS : "recommended Node security patches",
        target: cliRuntime.execPath ?? undefined,
        fixHint: installOwner
          ? formatInstallOwnerMessage(installOwner)
          : failure
            ? formatUnsupportedNodeVersionMessage(cliRuntime.version)
            : "Upgrade the Node.js runtime to the recommended security patch level. Compatible older Node remains usable.",
      });
    }
  }
  if (!isDefaultInstallIdentity(env)) {
    return findings;
  }
  try {
    const command = await resolveGatewayService().readCommand(env, {
      timeoutMs: resolveTimeoutMs(
        "commands.node-runtime-diagnostics.collect-node-runtime-findings",
        5_000,
      ),
    });
    const executable = command?.programArguments[0];
    if (executable && isNodeRuntime(executable)) {
      const runtime = await resolveNodeRuntimeInfo(executable, { ...env, ...command.environment });
      if (runtime.status === "probe-failed") {
        throw runtime.error;
      }
      const securityWarning =
        runtime.status === "supported" ? formatNodeSecurityWarning(runtime.version) : null;
      if (runtime.status === "unsupported" || securityWarning) {
        const layout = await summarizeGatewayServiceLayout(command);
        const owner = await readInstallOwner(
          layout?.packageRootReal ?? layout?.packageRoot ?? null,
        );
        findings.push({
          checkId: CHECK_ID,
          severity: "warning",
          source: "gateway-service",
          message: securityWarning
            ? `SECURITY WARNING: Recorded Gateway service runtime: ${securityWarning}`
            : `Gateway service Node ${runtime.version ?? "unknown"} is unsupported. Required: ${SUPPORTED_NODE_VERSIONS}.`,
          requirement: securityWarning
            ? "recommended Node security patches"
            : SUPPORTED_NODE_VERSIONS,
          fixHint: owner
            ? formatInstallOwnerMessage(owner)
            : securityWarning
              ? [
                  "If you set the Gateway port with `--port` at install time, include `--port <existing-port>` in either command below to keep that port. Reinstalling can start a stopped or unloaded service and restore automatic startup at login or boot, even if you disabled it. Use either command only if you want the managed Gateway running now and starting automatically.",
                  `If you pinned the managed Gateway runtime, update the pin to the upgraded Node with \`${formatRecoveryCommand('openclaw gateway install --runtime-path "<absolute-path-to-node>"', env)}\`.`,
                  `If the runtime is unpinned, run \`${formatRecoveryCommand("openclaw gateway install --runtime node", env)}\` to select Node again and restart the service. If Doctor still reports the old version, use the pin command above.`,
                  "For an externally managed service, have its deployment owner update the launcher. Compatible older Node remains usable.",
                ].join("\n")
              : [
                  ...(runtime.capabilityError ? [runtime.capabilityError] : []),
                  formatUnsupportedNodeVersionMessage(runtime.version),
                  "After switching Node, refresh a managed Gateway with `openclaw gateway install --force`; for an externally managed service, have its deployment owner update the launcher.",
                ].join("\n"),
        });
      }
    }
  } catch {
    findings.push({
      checkId: CHECK_ID,
      severity: "warning",
      source: "gateway-service",
      message: "The recorded Gateway service Node runtime could not be inspected.",
      fixHint: "Run `openclaw gateway status --deep` and check access to its recorded executable.",
    });
  }
  return findings;
}
