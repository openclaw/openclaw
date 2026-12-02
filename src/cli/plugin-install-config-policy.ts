import type { Command } from "commander";
import {
  resolvePluginInstallInvalidConfigPolicy,
  resolvePluginInstallRequestContext,
  type PluginInstallRequestContext,
} from "../plugins/install-config.js";
import { resolveBundledInstallOption } from "./plugins-install-bundled.js";

/** Commander resolves arguments and options before invoking pre-action hooks. */
function resolvePluginInstallPreactionRequest(
  actionCommand: Command,
): PluginInstallRequestContext | null {
  const opts = actionCommand.opts<Record<string, unknown>>();
  const marketplace = typeof opts.marketplace === "string" ? opts.marketplace : undefined;
  const rawSpec =
    typeof actionCommand.processedArgs[0] === "string" ? actionCommand.processedArgs[0] : null;
  if (!rawSpec) {
    return null;
  }
  const bundled = resolveBundledInstallOption(rawSpec, {
    bundled: opts.bundled === true,
    marketplace,
  });
  if (bundled?.ok === false) {
    return null;
  }
  const request = resolvePluginInstallRequestContext({
    rawSpec,
    marketplace,
    source: bundled?.request.source,
    localPath: bundled?.localPath,
  });
  return request.ok ? request.request : null;
}

export function allowsPluginInstallConfigRecovery(actionCommand: Command): boolean {
  return (
    resolvePluginInstallInvalidConfigPolicy(resolvePluginInstallPreactionRequest(actionCommand)) ===
    "allow-plugin-recovery"
  );
}
