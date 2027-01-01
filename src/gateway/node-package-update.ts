import { randomUUID } from "node:crypto";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { GATEWAY_CLIENT_IDS } from "../../packages/gateway-protocol/src/client-info.js";
import type { NodeUpdateStatus } from "../../packages/gateway-protocol/src/schema/nodes.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { compareOpenClawVersions } from "../config/version.js";
import { NODE_UPDATE_COMMAND } from "../infra/node-commands.js";
import { redactSensitiveText } from "../logging/redact.js";
import { VERSION } from "../version.js";
import {
  invokePublicNodeRegistry,
  isRegisteredNodeCommandAllowed,
  isNodeRunningWork,
  readNodeUpdateStatus,
  setNodeUpdateStatus,
} from "./node-registry-private.js";
import type { NodeSession } from "./node-registry.js";

const UPDATE_SCRIPT = `set -e
version=$1
if [ "$(uname)" = Darwin ]; then
  label=
  pid=$PPID
  while [ -z "$label" ] && [ "\${pid:-0}" -gt 1 ]; do
    label=$(launchctl list | awk -v pid="$pid" '$1 == pid { print $3 }')
    pid=$(ps -o ppid= -p "$pid" | tr -d ' ')
  done
  target="gui/$(id -u)/$label"
  definition=$(launchctl print "$target" 2>/dev/null || true)
else
  unit=$(sed -n 's#^.*/\\([^/]*\\.service\\).*$#\\1#p' /proc/self/cgroup | tail -n 1)
  definition=$(systemctl --user show "$unit" -p ExecStart --value 2>/dev/null || true)
fi
prefix=$(printf '%s\\n' "$definition" | sed -n 's#^.*[[:space:]=]\\(/.*\\)/lib/node_modules/openclaw/.*$#\\1#p' | head -n 1)
if [ -z "$prefix" ]; then
  echo "This node does not run as a service installed with npm." >&2
  exit 1
fi
npm install -g --prefix "$prefix" --allow-scripts=openclaw "openclaw@$version" --no-fund --no-audit --loglevel=error --min-release-age=0
installed=$(node "$prefix/lib/node_modules/openclaw/openclaw.mjs" --version)
case "$installed " in
  *" $version "*) ;;
  *) echo "Expected OpenClaw $version, found: $installed" >&2; exit 1 ;;
esac
if [ "$(uname)" = Darwin ]; then
  launchctl kickstart -k "$target"
else
  systemctl --user restart --no-block "$unit"
fi`;

/** The first release that includes `node.update.v1`. */
const FIRST_SELF_UPDATING_VERSION = "2026.12.24";

/** Nodes from before `node.update.v1` can still be updated by running npm on them. */
export function canUpdateNodePackage(nodeRegistry: object, node: NodeSession): boolean {
  const version = node.coreVersion ?? node.version;
  return (
    node.clientId === GATEWAY_CLIENT_IDS.NODE_HOST &&
    /^(linux|darwin|macos)/iu.test(node.platform ?? "") &&
    (compareOpenClawVersions(version, VERSION) ?? 0) < 0 &&
    (compareOpenClawVersions(version, FIRST_SELF_UPDATING_VERSION) ?? 0) < 0 &&
    node.commands.includes("system.run") &&
    isRegisteredNodeCommandAllowed(nodeRegistry, node.nodeId, NODE_UPDATE_COMMAND) &&
    isRegisteredNodeCommandAllowed(nodeRegistry, node.nodeId, "system.run")
  );
}

/** Returns the request ID, or nothing while the node is busy. `onChange` reports each new status. */
export function startNodePackageUpdate(
  nodeRegistry: object,
  node: NodeSession,
  onChange: () => void,
): string | undefined {
  const { nodeId } = node;
  const running = readNodeUpdateStatus(nodeRegistry, nodeId);
  if (running?.phase === "preparing" || running?.phase === "restarting") {
    return running.requestId;
  }
  if (isNodeRunningWork(nodeRegistry, node)) {
    return undefined;
  }
  const requestId = randomUUID();
  const isCurrent = () => readNodeUpdateStatus(nodeRegistry, nodeId)?.requestId === requestId;
  const report = (phase: NodeUpdateStatus["phase"], reason?: string) => {
    setNodeUpdateStatus(nodeRegistry, nodeId, {
      requestId,
      targetVersion: VERSION,
      phase,
      ...(reason ? { reason: sliceUtf16Safe(redactSensitiveText(reason), -2_000) } : {}),
    });
    onChange();
  };
  report("preparing");
  const timeoutMs = resolveTimeoutMs("gateway.node-package-update", 15 * 60_000);
  void invokePublicNodeRegistry(nodeRegistry, {
    nodeId,
    expectedConnId: node.connId,
    command: "system.run",
    params: { command: ["sh", "-c", UPDATE_SCRIPT, "openclaw-update", VERSION], timeoutMs },
    timeoutMs: timeoutMs + 5_000,
  })
    .then((result) => {
      if (!isCurrent()) {
        return;
      }
      const run = safeParseJsonRecord(result.payloadJSON ?? "");
      // The restart usually ends this connection before the command can answer.
      if (result.ok ? run?.success !== true : result.error?.code !== "DISCONNECTED") {
        const output = [run?.stderr, run?.error, run?.stdout, result.error?.message].find(
          (text): text is string => typeof text === "string" && text.trim() !== "",
        );
        report("failed", output?.trim() ?? "The update command failed without an error message.");
        return;
      }
      report("restarting");
      setTimeout(
        () => {
          if (isCurrent() && readNodeUpdateStatus(nodeRegistry, nodeId)?.phase === "restarting") {
            report("failed", `The device did not reconnect on ${VERSION}.`);
          }
        },
        resolveTimeoutMs("gateway.node-package-update-reconnect", 3 * 60_000),
      ).unref();
    })
    .catch((error: unknown) => {
      if (isCurrent()) {
        report("failed", error instanceof Error ? error.message : String(error));
      }
    });
  return requestId;
}
