import { resolveCodexAppServerLocalHomeDir } from "./auth-start-options.js";
import type {
  CodexBindingAppServerConnection,
  CodexBindingAppServerConnectionParams,
  CodexCatalogHomeDiscovery,
} from "./binding-connection.js";
import {
  resolveCodexAppServerRuntimeOptions,
  resolveCodexSupervisionAppServerRuntimeOptions,
} from "./config-runtime.js";
import { buildCodexAppServerConnectionFingerprint } from "./plugin-app-cache-key.js";

export async function resolveCodexBindingAppServerConnection(
  params: CodexBindingAppServerConnectionParams,
  discoverHomes: CodexCatalogHomeDiscovery | null,
): Promise<CodexBindingAppServerConnection> {
  const { binding, authProfileId, assertCurrent, assertCurrentAsync, ...runtimeParams } = params;
  await assertCurrentAsync?.();
  assertCurrent?.();
  const usesSupervisionConnection = binding?.connectionScope === "supervision";
  if (usesSupervisionConnection && runtimeParams.pluginConfig?.supervision?.enabled !== true) {
    throw new Error(
      "Codex supervision is disabled; refusing to open a native user-home supervised session",
    );
  }
  const resolveRuntimeOptions = usesSupervisionConnection
    ? resolveCodexSupervisionAppServerRuntimeOptions
    : resolveCodexAppServerRuntimeOptions;
  let appServer = resolveRuntimeOptions(runtimeParams);
  if (usesSupervisionConnection) {
    const persistedFingerprint =
      binding.pendingSupervisionBranch?.connectionFingerprint ??
      binding.appServerRuntimeFingerprint;
    const fingerprint = () =>
      buildCodexAppServerConnectionFingerprint(appServer, runtimeParams.agentDir);
    let currentFingerprint = fingerprint();
    if (
      persistedFingerprint &&
      currentFingerprint !== persistedFingerprint &&
      runtimeParams.agentDir
    ) {
      const homes = await discoverHomes?.(runtimeParams.agentDir);
      const home = homes?.find(
        (source) =>
          source.appServer.start.transport === "stdio" &&
          buildCodexAppServerConnectionFingerprint(source.appServer, source.agentDir) ===
            persistedFingerprint,
      );
      if (home) {
        home.assertCurrent();
        assertCurrent?.();
        appServer = resolveRuntimeOptions(runtimeParams);
        appServer = {
          ...appServer,
          start: {
            ...appServer.start,
            homeScope: "user",
            env: {
              ...appServer.start.env,
              CODEX_HOME: resolveCodexAppServerLocalHomeDir(
                home.appServer.start,
                home.agentDir,
                runtimeParams.env,
              ),
            },
          },
        };
        currentFingerprint = fingerprint();
      }
    }
    if (!persistedFingerprint || persistedFingerprint !== currentFingerprint) {
      throw new Error(
        "Codex supervision connection changed; refusing to operate on its bound native thread",
      );
    }
  }
  assertCurrent?.();
  return {
    appServer,
    usesSupervisionConnection,
    clientAuthProfileId:
      usesSupervisionConnection || appServer.start.homeScope === "user" ? null : authProfileId,
  };
}
