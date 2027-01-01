import { addSafeTimeoutDelayGraceMs } from "openclaw/plugin-sdk/number-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { findCodexBwrapDenial } from "../bwrap-denial.js";
import type { CodexAppServerClient } from "./client.js";
import { collectDynamicToolContentText } from "./event-projector-tool-output.js";
import {
  isJsonObject,
  type CodexPreparedServerNotification,
  type CodexSandboxPolicy,
} from "./protocol.js";

export function createWorkspaceSandboxWarning(params: {
  client: CodexAppServerClient;
  cwd?: string;
  config?: Parameters<typeof resolveTimeoutMs>[2];
  sandboxPolicy: Extract<CodexSandboxPolicy, { type: "workspaceWrite" | "readOnly" }>;
  signal: AbortSignal;
}) {
  let checked = false;
  return (
    notification: CodexPreparedServerNotification,
    rawToolName: (callId: string) => string | undefined,
  ) => {
    if (checked || params.signal.aborted || !isJsonObject(notification.params)) {
      return undefined;
    }
    const item = notification.params.item;
    if (!isJsonObject(item)) {
      return undefined;
    }
    if (notification.method === "rawResponseItem/completed" && typeof item.call_id === "string") {
      if (item.type !== "custom_tool_call_output" && item.type !== "function_call_output") {
        return undefined;
      }
      const name = rawToolName(item.call_id);
      if (name !== "apply_patch" && name !== "exec_command") {
        return undefined;
      }
      const output =
        typeof item.output === "string" ? item.output : collectDynamicToolContentText(item.output);
      if (
        !(name === "apply_patch"
          ? output.trim() === "patch rejected by user" ||
            /^Exit code: 1\r?\nWall time: [^\n]*\nOutput:\r?\nFailed to write file /u.test(output)
          : /^(?:Chunk ID: [^\n]+\n)?Wall time: \d+\.\d+ seconds\nProcess exited with code 1\n/u.test(
              output,
            ) && findCodexBwrapDenial(output))
      ) {
        return undefined;
      }
    } else if (
      notification.method !== "item/completed" ||
      item.type !== "commandExecution" ||
      item.status !== "failed" ||
      item.exitCode !== 1 ||
      typeof item.aggregatedOutput !== "string" ||
      !findCodexBwrapDenial(item.aggregatedOutput)
    ) {
      return undefined;
    }

    const namespaceOnly = params.sandboxPolicy.type === "readOnly";
    checked = true;
    const timeoutMs = resolveTimeoutMs(
      "plugin.codex.workspace-sandbox.probe",
      2_000,
      params.config,
    );
    return params.client
      .request(
        "command/exec",
        {
          command: ["/bin/true"],
          cwd: namespaceOnly ? "/" : params.cwd,
          sandboxPolicy: params.sandboxPolicy,
          timeoutMs,
          outputBytesCap: 4_096,
        },
        {
          signal: params.signal,
          timeoutMs: addSafeTimeoutDelayGraceMs(
            timeoutMs,
            resolveTimeoutMs(
              "plugin.codex.workspace-sandbox.probe-response-grace",
              1_000,
              params.config,
            ),
          ),
        },
      )
      .then(
        (probe) =>
          probe.exitCode === 1 && findCodexBwrapDenial(probe.stderr)
            ? namespaceOnly
              ? "A separate read-only check confirmed that the host denied Bubblewrap permission to create a namespace or configure loopback. The check did not test or change this turn’s network proxy. Run openclaw doctor on the Gateway host for repair steps."
              : "A separate check confirmed that Codex cannot start its workspace sandbox. The host denied Bubblewrap permission to create a namespace or configure loopback. Run openclaw doctor on the Gateway host for repair steps."
            : undefined,
        () => undefined,
      );
  };
}
