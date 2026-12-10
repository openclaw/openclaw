import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Command } from "commander";
import { runCommandWithRuntime, theme } from "openclaw/plugin-sdk/cli-runtime";
import { resolveLocalHostIdentityV1 } from "openclaw/plugin-sdk/gateway-config-runtime";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { defaultRuntime, info } from "openclaw/plugin-sdk/runtime-env";
import { relayListenerAudience } from "../../chrome-extension/modules/relay-auth-v2-crypto.js";
import {
  FOUNDATION_CHROME_WEB_STORE_URL,
  NativeHostSetupContextError,
  normalizeExtensionInstallWaitMs,
  repairChromeExtensionNativeHosts,
  removeChromeStoreInstallRequests,
  resolveChromeExtensionLoadPath,
  resolveNativeHostPath,
  uninstallChromeExtensionNativeHosts,
} from "../browser/extension-install.js";
import {
  browserPairingProfile,
  buildBrowserExtensionPairing,
} from "../browser/extension-pairing.js";
import { browserRelayMinimumAuthVersion } from "../browser/extension-relay/auth-release.js";
import {
  BROWSER_RELAY_AUTH_LABEL,
  relayKeyIdFromHex,
} from "../browser/extension-relay/auth-v2-crypto.js";
import { readServingRelayStatus } from "../browser/extension-relay/owner-client.js";
import { ensureExtensionRelayToken } from "../browser/extension-relay/relay-auth.js";
import {
  observeBrowserExtensionSetup,
  runBrowserExtensionSetup,
} from "../browser/extension-setup.js";
import { runBrowserCliCommand, type BrowserParentOpts } from "./browser-cli-shared.js";

function requestedRelayAuthVersion(value: unknown): 2 | 3 {
  if (value === undefined) {
    return browserRelayMinimumAuthVersion();
  }
  if (value === "2" || value === "3") {
    return value === "3" ? 3 : 2;
  }
  throw new Error("--auth-version must be 2 or 3");
}

async function discoverCdpRelay(profile?: string) {
  const cfg = await captureRuntimeConfigAsyncReader()();
  const { resolved, name, relayPort } = browserPairingProfile(cfg, profile);
  const token = await ensureExtensionRelayToken();
  const owner = await readServingRelayStatus(relayPort, name ?? "default", token);
  return { resolved, name, relayPort, token, owner };
}

async function buildCdpEndpoint(
  { resolved, name, relayPort, token, owner }: Awaited<ReturnType<typeof discoverCdpRelay>>,
  legacyBearer: boolean,
  requested: unknown,
) {
  const minimumAuthVersion = owner?.v2Deadline === 0 ? 3 : browserRelayMinimumAuthVersion();
  const authVersion =
    requested === undefined ? minimumAuthVersion : requestedRelayAuthVersion(requested);
  const browserUrl = `http://127.0.0.1:${relayPort}`;
  if (legacyBearer && !resolved.extensionRelay.allowLegacyAuth) {
    throw new Error(
      "Legacy browser relay auth is disabled; remove --legacy-bearer and use Browser Relay Authentication v3.",
    );
  }
  if (authVersion === 2 && minimumAuthVersion === 3) {
    throw new Error(
      "Browser relay authentication v3 is required; update this client and use --auth-version 3.",
    );
  }
  return {
    ...(authVersion === 3 && {
      schemaVersion: 1,
      owner: await resolveLocalHostIdentityV1(),
      profile: name ?? "default",
      minimumAuthVersion,
    }),
    browserUrl,
    wsEndpoint: `ws://127.0.0.1:${relayPort}/cdp`,
    auth: {
      label: BROWSER_RELAY_AUTH_LABEL,
      version: authVersion,
      keyId: relayKeyIdFromHex(token),
      ...(authVersion === 3 && { audience: relayListenerAudience("relay", relayPort) }),
      challengeUrl: `${browserUrl}/_openclaw/relay/auth/v${authVersion}/challenge`,
      completeUrl: `${browserUrl}/_openclaw/relay/auth/v${authVersion}/complete`,
      role: "cdp",
      transport: "connection",
      method: "SEQUENCE",
      resource: "/json/version -> /cdp",
      flow: "cdp",
    },
    ...(legacyBearer ? { headers: { Authorization: `Bearer ${token}` } } : {}),
  };
}

export function registerBrowserExtensionCommands(
  browser: Command,
  parentOpts: (cmd: Command) => BrowserParentOpts,
  pluginRoot?: string,
) {
  // extensions/browser/dist/cli/ -> extensions/browser/
  const defaultPluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const resolvedPluginRoot = pluginRoot ?? defaultPluginRoot;
  const bundledDir = path.join(pluginRoot || defaultPluginRoot, "chrome-extension");
  const extension = browser
    .command("extension")
    .description("Install and inspect the OpenClaw Chrome extension bootstrap");

  extension
    .command("native-host", { hidden: true })
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async () => {
      // The entry owns binary framing and origin validation. Never print CLI diagnostics here.
      try {
        const entry = await resolveNativeHostPath(resolvedPluginRoot);
        await import(pathToFileURL(entry).href);
      } catch {
        process.exitCode = 1;
      }
    });

  extension
    .command("setup")
    .description("Inspect, prepare, or verify automatic Chrome setup on this host")
    .option("--action <action>", "inspect, install, or verify", "inspect")
    .option("--native-host-executable <path>", "Local self-contained Windows bootstrap executable")
    .option("--browser-profile <name>", "Local extension profile")
    .option("--wait-ms <ms>", "Bounded Chrome discovery wait", "1000")
    .option("--json", "Print the redacted setup result")
    .action(async (opts, command) => {
      await runCommandWithRuntime(
        defaultRuntime,
        async () => {
          if (opts.action !== "inspect" && opts.action !== "install" && opts.action !== "verify") {
            throw new Error("--action must be inspect, install, or verify");
          }
          const result = await runBrowserExtensionSetup({
            action: opts.action,
            nativeHostExecutable: opts.nativeHostExecutable,
            bundledDir,
            pluginRoot: resolvedPluginRoot,
            cfg: await captureRuntimeConfigAsyncReader()(),
            profile: opts.browserProfile ?? parentOpts(command).browserProfile,
            waitMs: normalizeExtensionInstallWaitMs(opts.waitMs),
          });
          if (opts.json || parentOpts(command).json) {
            defaultRuntime.writeJson(result);
          } else {
            defaultRuntime.log(
              `${result.target.hostname} · ${result.target.profile}: ${result.phase} (${result.reason}); next: ${result.nextAction}`,
            );
          }
        },
        (error: unknown) => {
          defaultRuntime.error(
            error instanceof NativeHostSetupContextError
              ? error.message
              : "Chrome setup could not finish. Check the action, local profile, and native host installation. If automatic Windows selection is unverified, repair the intended existing profile with --browser-profile <name> --action install.",
          );
          defaultRuntime.exit(1);
        },
      );
    });

  extension
    .command("path")
    .description("Print the unpacked Chrome extension directory (Load unpacked)")
    .action(async () => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        defaultRuntime.log(await resolveChromeExtensionLoadPath(bundledDir));
      });
    });

  extension
    .command("install")
    .description("Set up the Chrome extension and request supported Store installation")
    .option(
      "--browser-profile <name>",
      "Local extension profile; repair preserves an owned selector",
    )
    .option("--native-host-executable <path>", "Local self-contained Windows bootstrap executable")
    .option(
      "--no-store",
      "Prepare native bootstrap and development files without requesting Store installation",
    )
    .option("--json", "Print a machine-readable status report")
    .option(
      "--wait-ms <ms>",
      "How long to wait after pre-registration for Chrome to verify the extension",
      String(30_000),
    )
    .action(async (opts, command) => {
      await runBrowserCliCommand(async () => {
        const json = opts.json === true || parentOpts(command).json === true;
        const waitMs = normalizeExtensionInstallWaitMs(opts.waitMs);
        if (!json) {
          defaultRuntime.log(info("Preparing the OpenClaw Chrome extension…"));
        }
        const status = await observeBrowserExtensionSetup({
          action: "install",
          nativeHostExecutable: opts.nativeHostExecutable,
          bundledDir,
          pluginRoot: resolvedPluginRoot,
          waitMs,
          requestStoreInstall: opts.store !== false,
          profile: opts.browserProfile ?? parentOpts(command).browserProfile,
          onProgress: json ? undefined : (message) => defaultRuntime.log(info(message)),
        });
        if (json) {
          defaultRuntime.writeJson(status);
        } else {
          for (const issue of status.issues) {
            defaultRuntime.error(theme.warn(issue));
          }
          defaultRuntime.log(
            status.manualSetupRequired
              ? theme.warn(
                  status.platformSupport === "manual_required"
                    ? "Automatic native bootstrap is not supported on this platform; use Settings for manual pairing."
                    : status.storeInstallRequests.some((entry) => entry.state === "requested")
                      ? `Store installation requested. Enable OpenClaw in chrome://extensions and approve Chrome's prompt. If it has not appeared, restart Chrome when convenient or add it from ${FOUNDATION_CHROME_WEB_STORE_URL}. Run extension status to check setup again.`
                      : `Setup needs attention. Add OpenClaw from ${FOUNDATION_CHROME_WEB_STORE_URL} after native registration succeeds. For development, load the printed unpacked path. If the extension attempted setup before the native host existed, restart Chrome once.`,
                )
              : info(
                  `Native host and extension identity verified for ${status.discovered.length + status.storeDiscovered.length} profile registration(s). Check the extension popup for Connected before using browser automation.`,
                ),
          );
        }
        if (status.manualSetupRequired) {
          defaultRuntime.exit(1);
        }
      });
    });

  extension
    .command("repair")
    .description("Inspect or repair existing native hosts without browser profile discovery")
    .option(
      "--from <entrypoint>",
      "Repair only registrations referencing this exact absolute entrypoint",
    )
    .option("--dry-run", "Inspect registered targets without changing files", false)
    .option("--json", "Print a machine-readable repair report")
    .action(async (opts, command) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const result = await repairChromeExtensionNativeHosts({
          bundledDir,
          pluginRoot: resolvedPluginRoot,
          fromNativeHostPath: opts.from,
          dryRun: opts.dryRun === true,
        });
        if (opts.json === true || parentOpts(command).json === true) {
          defaultRuntime.writeJson(result);
        } else {
          for (const message of [...result.changes, ...result.warnings]) {
            defaultRuntime.log(message);
          }
          defaultRuntime.log(
            `Registered native entries: ${result.retainedNativeHostPaths.join(", ") || "none"}`,
          );
        }
        if (result.manualRequired || !result.retentionSafe || result.warnings.length > 0) {
          defaultRuntime.exit(1);
        }
      });
    });

  extension
    .command("status")
    .description("Inspect extension copies, Chrome IDs, and native-host registrations")
    .option("--native-host-executable <path>", "Local self-contained Windows bootstrap executable")
    .option("--browser-profile <name>", "Local extension profile")
    .option("--json", "Print a machine-readable status report")
    .action(async (opts, command) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const json = opts.json === true || parentOpts(command).json === true;
        const status = await observeBrowserExtensionSetup({
          action: "inspect",
          profile: opts.browserProfile ?? parentOpts(command).browserProfile,
          nativeHostExecutable: opts.nativeHostExecutable,
          pluginRoot: resolvedPluginRoot,
          bundledDir,
        });
        if (json) {
          defaultRuntime.writeJson(status);
          return;
        }
        defaultRuntime.log(
          [
            `Extension copy: ${status.installedCopy.owned ? "installed" : "bundled fallback"}`,
            `Store request:  ${status.storeInstallRequests.length > 0 ? status.storeInstallRequests.map((entry) => `${entry.browser}: ${entry.state ?? "unknown"}`).join(", ") : "use the Chrome Web Store"}`,
            `Store:          ${status.storeDiscovered.length > 0 ? status.storeDiscovered.map((entry) => `${entry.extensionId} (${entry.browser}/${entry.profile}; ${entry.enabled ? "enabled" : entry.awaitingApproval ? "awaiting approval" : "disabled"})`).join(", ") : "not detected"}`,
            `Development:    ${status.discovered.length > 0 ? status.discovered.map((entry) => `${entry.extensionId} (${entry.browser}/${entry.profile})`).join(", ") : "none detected"}`,
            `Load unpacked:  ${status.installedCopy.owned ? status.installedCopy.path : status.bundledPath}`,
            `Native hosts:   ${status.registrations.filter((entry) => entry.state === "owned").length} owned`,
            `Setup:          ${status.manualSetupRequired ? "manual action required" : "automatic bootstrap ready"}`,
          ].join("\n"),
        );
      });
    });

  extension
    .command("uninstall-store")
    .description(
      "Remove OpenClaw-owned Store install requests; Chrome may remove the extension on restart",
    )
    .option("--json", "Print a machine-readable removal report")
    .action(async (opts, command) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        if (process.platform === "win32") {
          throw new Error(
            "Windows Store removal belongs to uninstall-host --remove-store; no standalone Store writer is available.",
          );
        }
        const result = await removeChromeStoreInstallRequests();
        if (opts.json === true || parentOpts(command).json === true) {
          defaultRuntime.writeJson(result);
        } else {
          defaultRuntime.log(
            info(
              `Removed ${result.removed.length} owned Store install request(s). Chrome may remove externally installed copies on its next start. Native hosts are unchanged.`,
            ),
          );
          for (const refused of result.refused) {
            defaultRuntime.error(theme.warn(`Refused foreign Store registration: ${refused}`));
          }
        }
        if (result.refused.length > 0) {
          defaultRuntime.exit(1);
        }
      });
    });

  extension
    .command("uninstall-host")
    .description("Remove only OpenClaw-owned Chrome native-host registrations")
    .option("--native-host-executable <path>", "Local self-contained Windows bootstrap executable")
    .option("--browser-profile <name>", "Local extension profile")
    .option("--remove-store", "Remove owned Windows Store requests before native registration")
    .option("--json", "Print a machine-readable removal report")
    .action(async (opts, command) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const json = opts.json === true || parentOpts(command).json === true;
        const result = await uninstallChromeExtensionNativeHosts({
          pluginRoot: resolvedPluginRoot,
          nativeHostExecutable: opts.nativeHostExecutable,
          browserProfile: opts.browserProfile ?? parentOpts(command).browserProfile,
          removeStore: opts.removeStore === true,
        });
        if (json) {
          defaultRuntime.writeJson(result);
        } else {
          defaultRuntime.log(
            result.manualRequired
              ? theme.warn("Windows native-host removal is manual; no registry key was changed.")
              : info(`Removed ${result.removed.length} owned native-host artifact(s).`),
          );
          for (const refused of result.refused) {
            defaultRuntime.error(theme.warn(`Refused registration removal: ${refused}`));
          }
        }
        if (result.refused.length) {
          defaultRuntime.exit(1);
        }
      });
    });

  extension
    .command("pair")
    .description("Print an advanced manual pairing string")
    .option("--auth-version <version>", "Request pairing authentication version (2 or 3)")
    .option("--json", "Print the pairing string as JSON")
    .option("--local-gateway", "Pair through this host’s local Gateway for desktop native helpers")
    .option(
      "--gateway-url <url>",
      "Print a remote pairing string for a Chrome on another machine (e.g. wss://gateway.example.com)",
    )
    .action(async (opts, command) => {
      await runBrowserCliCommand(async () => {
        const json = opts.json === true || parentOpts(command).json === true;
        const cfg = await captureRuntimeConfigAsyncReader()();
        const localGateway = opts.localGateway === true;
        if (localGateway && opts.gatewayUrl !== undefined) {
          throw new Error("--local-gateway cannot be combined with --gateway-url");
        }
        if (localGateway && cfg.gateway?.mode === "remote") {
          throw new Error("--local-gateway requires a local Gateway configuration");
        }
        const result = await buildBrowserExtensionPairing({
          cfg,
          authVersion: requestedRelayAuthVersion(opts.authVersion),
          profile: parentOpts(command).browserProfile,
          gatewayRpc: parentOpts(command),
          gatewayUrl: opts.gatewayUrl,
          localTransport: localGateway ? "gateway" : undefined,
        });
        const remote = result.topology === "direct-remote";
        if (json) {
          defaultRuntime.writeJson({
            pairingString: result.pairingString,
            relayPort: result.relayPort,
            remote,
          });
          return;
        }
        const setupLine = remote
          ? info(
              "Remote pairing: load and pair the extension on the machine running Chrome; it connects to this gateway over wss://.",
            )
          : info("Run this on the machine that hosts the browser (gateway host or browser node).");
        defaultRuntime.log(
          [
            setupLine,
            info("1. Load the extension: chrome://extensions → Developer mode → Load unpacked →"),
            `   ${bundledDir}`,
            info("2. Open the OpenClaw popup and paste this pairing string:"),
            "",
            theme.heading(result.pairingString),
            "",
            info("The relay key is a host-local secret; keep it private."),
          ].join("\n"),
        );
      });
    });

  let discovery: Awaited<ReturnType<typeof discoverCdpRelay>>;
  const cdp = extension
    .command("cdp")
    .description("Print non-secret Browser Relay Authentication CDP metadata")
    .option("--json", "Print the endpoint as JSON")
    .option(
      "--legacy-bearer",
      "Print the legacy Bearer header while browser.extensionRelay.allowLegacyAuth is enabled",
    )
    .action(async (opts, command) => {
      await runBrowserCliCommand(async () => {
        const json = opts.json === true || parentOpts(command).json === true;
        const legacyBearer = opts.legacyBearer === true;
        const endpoint = await buildCdpEndpoint(discovery, legacyBearer, opts.authVersion);
        if (legacyBearer) {
          defaultRuntime.error(
            theme.warn(
              "Warning: --legacy-bearer reveals the relay key in an authorization header. Migrate this client to Browser Relay Authentication v3.",
            ),
          );
        }
        if (json) {
          defaultRuntime.writeJson(endpoint);
          return;
        }
        const lines = [
          info("Relay CDP endpoint (pair the extension first):"),
          `browserUrl: ${endpoint.browserUrl}`,
          `wsEndpoint: ${endpoint.wsEndpoint}`,
          `auth:       ${endpoint.auth.label} v${endpoint.auth.version}`,
          `keyId:      ${endpoint.auth.keyId}`,
          `challenge:  POST ${endpoint.auth.challengeUrl}`,
          `complete:   POST ${endpoint.auth.completeUrl}`,
          `sequence:   ${endpoint.auth.resource}`,
        ];
        if (endpoint.headers) {
          lines.push(`legacy:     Authorization: ${endpoint.headers.Authorization}`);
        } else {
          lines.push("", info("No relay key or authorization header is printed."));
        }
        defaultRuntime.log(lines.join("\n"));
      });
    });
  extension.hook("preSubcommand", async (parent, command) => {
    if (command !== cdp) {
      return;
    }
    if (!parent.args.some((arg) => arg === "--help" || arg === "-h")) {
      discovery = await discoverCdpRelay(parentOpts(command).browserProfile);
      if (discovery.owner && discovery.owner.v2Deadline === undefined) {
        return;
      }
    }
    cdp.option("--auth-version <version>", "Request versioned relay metadata (2 or 3)");
  });
}
