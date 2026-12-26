import type { Command } from "commander";
import { callGatewayCli } from "../gateway/call.js";
import { defaultRuntime } from "../runtime.js";
import { createLazyRuntimeMethod } from "../shared/lazy-runtime.js";

const disposeAllSessionMcpRuntimes = createLazyRuntimeMethod(
  () => import("../agents/agent-bundle-mcp-manager-api.js"),
  (runtime) => runtime.disposeAllSessionMcpRuntimes,
);

export function registerMcpReloadCommand(mcp: Command): void {
  mcp
    .command("reload")
    .description(
      "Dispose cached CLI-local MCP runtimes and reload Gateway runtimes from published config",
    )
    .action(async () => {
      let gatewayReloaded = false;
      let gatewayError: string | undefined;
      try {
        const result = await callGatewayCli<{ reloaded?: boolean }>({
          method: "mcp.reloadRuntimes",
          params: {},
          timeoutMs: 10_000,
        });
        gatewayReloaded = result?.reloaded === true;
      } catch (err) {
        gatewayError = err instanceof Error ? err.message : String(err);
      }
      await disposeAllSessionMcpRuntimes();
      defaultRuntime.log(
        gatewayReloaded
          ? "Disposed cached CLI-local MCP runtimes. Reloaded Gateway MCP runtimes from the published Gateway config. This command does not apply pending on-disk edits."
          : `Disposed cached CLI-local MCP runtimes. Gateway-side reload was not confirmed${gatewayError ? ` (${gatewayError})` : ""}.`,
      );
    });
}
