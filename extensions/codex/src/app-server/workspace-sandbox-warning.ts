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

    // Standalone command/exec cannot see a proxy profile defined on thread/start.config
    // (Codex 0.172 command_exec_processor.rs:213-238). In that case check namespace
    // setup only, outside the workspace. Never substitute a policy on the actual turn.
    const namespaceOnly = params.sandboxPolicy.type === "readOnly";
    checked = true;
    return params.client
      .request(
        "command/exec",
        {
          command: ["/bin/true"],
          cwd: namespaceOnly ? "/" : params.cwd,
          sandboxPolicy: params.sandboxPolicy,
          timeoutMs: 2_000,
          outputBytesCap: 4_096,
        },
        { signal: params.signal, timeoutMs: 3_000 },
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
