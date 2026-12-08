// Private helper surface for bundled plugins with configured local IPC.
// Keep managed proxy bypass capabilities out of the public plugin SDK surface.

export { fetchConfiguredLocalOriginWithSsrFGuard } from "../infra/net/fetch-guard.js";
export { registerManagedProxyBrowserCdpBypass } from "../infra/net/proxy/proxy-lifecycle.js";

export async function loadConfiguredLocalProcessInspection() {
  const [{ resolveLsofCommand }, { readProcessIdentity }, { readProcessCommand }] =
    await Promise.all([
      import("../infra/ports-lsof.js"),
      import("@openclaw/proc-safe/identity"),
      import("@openclaw/proc-safe/inspect"),
    ]);
  return {
    resolveLsofCommand,
    readProcessIdentity,
    readLocalProcessCommand: (pid: number, excludedEnvironmentKeys: readonly string[]) => {
      const command = readProcessCommand(pid, { environmentKeys: excludedEnvironmentKeys });
      if (command && Object.keys(command.environment).length === 0) {
        return { executable: command.executable, argv: command.argv };
      }
      return undefined;
    },
  };
}
