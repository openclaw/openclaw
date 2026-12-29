import { hostname } from "node:os";
import type {
  DesktopPermissionId,
  DesktopTestResult,
  GatewayDesktopStatus,
} from "../../../packages/gateway-protocol/src/schema/computer.js";
import { resolveConfigPath, resolveIsConfigReadOnly } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { pluginEnablementBlockReason } from "../../plugins/config-state.js";
import type { PassiveComputerProfile } from "./computer-consent.js";
import { hasManagedComputerOverride, resolveGatewayComputerTarget } from "./computer-target.js";

function targetKey(config: OpenClawConfig, path: string) {
  return JSON.stringify([
    path,
    process.platform,
    resolveGatewayComputerTarget(config),
    config.desktop?.computer,
    config.plugins?.entries?.["cua-computer"]?.enabled,
    Boolean(process.env.OPENCLAW_CUA_DRIVER_ENDPOINT),
  ]);
}
export function createDesktopTestFacts() {
  let last: { key: string; test: DesktopTestResult } | undefined;
  return {
    record(config: OpenClawConfig, path: string, test: DesktopTestResult) {
      last = { key: targetKey(config, path), test };
    },
    read(config: OpenClawConfig, path: string) {
      return last?.key === targetKey(config, path) ? last.test : null;
    },
    reconcile(config: OpenClawConfig) {
      if (last && last.key !== targetKey(config, resolveConfigPath())) {
        last = undefined;
      }
    },
  };
}

export async function readDesktopSetupStatus(
  config: OpenClawConfig,
  runtime: OpenClawConfig,
  path: string,
  facts: ReturnType<typeof createDesktopTestFacts>,
  ready: boolean,
  signal?: AbortSignal,
  hasProvider = false,
  passive?: PassiveComputerProfile,
): Promise<GatewayDesktopStatus> {
  const computer = config.desktop?.computer;
  const selection = computer === "off" ? "off" : computer ? "on" : "unset";
  const route = resolveGatewayComputerTarget(runtime);
  const blocked = pluginEnablementBlockReason(config.plugins, "cua-computer");
  const runtimeEnabled =
    runtime.plugins?.entries?.["cua-computer"]?.enabled === true &&
    !(runtime.plugins === config.plugins
      ? blocked
      : pluginEnablementBlockReason(runtime.plugins, "cua-computer"));
  const aligned =
    route === resolveGatewayComputerTarget(config) && runtime.desktop?.computer === computer;
  const managed = hasManagedComputerOverride(config);
  const manual = Boolean(process.env.OPENCLAW_CUA_DRIVER_ENDPOINT);
  const enabled = !blocked && config.plugins?.entries?.["cua-computer"]?.enabled === true;
  const pendingApplication =
    selection === "on" && !managed && !manual && (!aligned || enabled !== runtimeEnabled);
  const target =
    route === "off"
      ? "none"
      : route === "managed"
        ? "managed"
        : manual
          ? "manual"
          : runtime.desktop?.computer
            ? "interactive"
            : hasProvider || runtimeEnabled
              ? "manual"
              : "none";
  let approval: GatewayDesktopStatus["approval"] = "unknown";
  const writable = !resolveIsConfigReadOnly() && config.gateway?.mode !== "remote";
  let canTurnOff = selection === "on" || (selection === "unset" && enabled && !managed && !manual);
  try {
    const consent = await import("./computer-consent.js");
    signal?.throwIfAborted();
    if (computer && computer !== "off" && process.platform !== "win32") {
      const current = await racePromiseWithAbortSignal(
        () =>
          passive
            ? consent.captureComputerConsent(computer, path, passive)
            : consent.captureComputerConsent(computer, path),
        signal,
      );
      if (current) {
        approval = (await racePromiseWithAbortSignal(() => current(signal), signal))
          ? "valid"
          : "missing";
      } else {
        approval = "missing";
      }
    } else if (selection !== "on" && (selection !== "off" || writable)) {
      if (writable && !canTurnOff) {
        canTurnOff = await racePromiseWithAbortSignal(
          () =>
            passive
              ? consent.hasStoredComputerConsent(path, passive)
              : consent.hasStoredComputerConsent(path),
          signal,
        );
      }
      approval = "missing";
    }
  } catch {
    signal?.throwIfAborted();
  }
  const lastTest = facts.read(config, path);
  if (
    selection === "on" &&
    approval === "unknown" &&
    lastTest?.outcome === "failed" &&
    lastTest.step === "approval"
  ) {
    approval = "missing";
  }
  const ids: DesktopPermissionId[] = ["accessibility", "screenRecording", "eventPosting"];
  const actions: GatewayDesktopStatus["actions"] = [];
  if (
    !blocked &&
    !managed &&
    !manual &&
    config.gateway?.mode !== "remote" &&
    (selection === "on" || approval !== "unknown")
  ) {
    if (selection === "on" && approval !== "missing" && enabled) {
      actions.push("test");
      if (process.platform === "darwin" && writable && approval === "valid") {
        actions.push("repair");
      }
    } else if (writable) {
      actions.push("setup");
    }
  }
  if (writable && canTurnOff) {
    actions.push("off");
  }
  let availability: GatewayDesktopStatus["availability"] = "unknown";
  if (ready && target === "manual") {
    availability = "available";
  } else if (aligned && target === "none") {
    availability = "unavailable";
  } else if (aligned && target === "interactive") {
    if (!runtimeEnabled || approval === "missing") {
      availability = "unavailable";
    } else if (ready && approval === "valid") {
      availability = "available";
    }
  }
  return {
    hostName: hostname(),
    platform: process.platform,
    target,
    selection,
    ...(pendingApplication ? { pendingApplication: true } : {}),
    approval,
    availability,
    permissions: ids.map((id) => ({
      id,
      state:
        process.platform !== "darwin"
          ? "notApplicable"
          : lastTest?.outcome === "failed" && lastTest.step === id
            ? "missing"
            : "unknown",
    })),
    lastTest,
    actions,
  };
}
