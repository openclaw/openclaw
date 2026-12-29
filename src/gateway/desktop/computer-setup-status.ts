import { hostname } from "node:os";
import type {
  DesktopPermissionId,
  DesktopTestResult,
  GatewayDesktopStatus,
} from "../../../packages/gateway-protocol/src/schema/computer.js";
import { resolveConfigPath, resolveIsConfigReadOnly } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { resolveGatewayComputerTarget } from "./computer-target.js";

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
  facts: ReturnType<typeof createDesktopTestFacts>,
  ready: boolean,
  signal?: AbortSignal,
): Promise<GatewayDesktopStatus> {
  const path = resolveConfigPath();
  const computer = config.desktop?.computer;
  const selection = computer === "off" ? "off" : computer ? "on" : "unset";
  const route = resolveGatewayComputerTarget(config);
  const manual = Boolean(process.env.OPENCLAW_CUA_DRIVER_ENDPOINT);
  const enabled = config.plugins?.entries?.["cua-computer"]?.enabled === true;
  const target =
    route === "off"
      ? "none"
      : route === "managed"
        ? "managed"
        : manual
          ? "manual"
          : selection === "on"
            ? "interactive"
            : enabled
              ? "manual"
              : "none";
  let approval: GatewayDesktopStatus["approval"] = "unknown";
  let stored = false;
  try {
    const consent = await import("./computer-consent.js");
    signal?.throwIfAborted();
    if (computer && computer !== "off" && process.platform !== "win32") {
      const current = await racePromiseWithAbortSignal(
        () => consent.captureComputerConsent(computer, path),
        signal,
      );
      if (current) {
        approval = (await racePromiseWithAbortSignal(() => current(signal), signal))
          ? "valid"
          : "missing";
      } else {
        approval = "missing";
      }
    } else if (selection !== "on") {
      stored = await racePromiseWithAbortSignal(
        () => consent.hasStoredComputerConsent(path),
        signal,
      );
      approval = "missing";
    }
  } catch {
    signal?.throwIfAborted();
  }
  const lastTest = facts.read(config, path);
  if (approval === "unknown" && lastTest?.outcome === "failed" && lastTest.step === "approval") {
    approval = "missing";
  }
  const ids: DesktopPermissionId[] = ["accessibility", "screenRecording", "eventPosting"];
  const actions: GatewayDesktopStatus["actions"] = [];
  const writable = !resolveIsConfigReadOnly() && !manual && config.gateway?.mode !== "remote";
  if (route !== "managed" && !manual && config.gateway?.mode !== "remote") {
    if (selection === "on" && approval !== "missing" && enabled) {
      actions.push("test");
      if (process.platform === "darwin" && writable && approval === "valid") {
        actions.push("repair");
      }
    } else if (writable) {
      actions.push("setup");
    }
  }
  if (
    writable &&
    (selection === "on" || stored || (selection === "unset" && enabled && route !== "managed"))
  ) {
    actions.push("off");
  }
  return {
    hostName: hostname(),
    platform: process.platform,
    target,
    selection,
    approval,
    availability:
      target === "none" ||
      (target === "interactive" &&
        (!enabled ||
          approval === "missing" ||
          (lastTest?.outcome === "failed" && lastTest.step === "policy")))
        ? "unavailable"
        : ready && target === "interactive" && approval === "valid"
          ? "available"
          : "unknown",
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
